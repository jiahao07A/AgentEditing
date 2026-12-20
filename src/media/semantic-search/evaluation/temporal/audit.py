"""Read-only replay and export of label-free ranks. Does not load a model."""
import json
import hashlib
import math
import os
import sqlite3
import sys
from pathlib import Path

import numpy as np
from protocol import (BUDGET, CAP, GIB, MODES, START, STATIC, VIDEO, WIDTHS, budget,
                      cache_key, capture, order, plan, rank, window_set)
from gpu_budget import MAX_GAP, RESERVE
from protocol import admission_lock, check_order, space
from windows import read, require, save, sha


def audit_phase(root, side, phase, pause=None):
    out = pause or root / (side + "-run-" + phase)
    state = read(out / "status.json")
    initial = read(out / "start.json")
    for k in ("phase", "split", "capture", "spent", "initial", "prefix", "lock"):
        require(initial[k] == state[k], "Phase identity changed")
    require(state["lock"] == (os.environ["AE_TEMPORAL_LOCK"] if side == "acceptance" else None),
            "Attempt lock mismatch")
    expected = "pause" if pause else ("cancel" if phase == "cancel" else "complete")
    require(state["status"] == expected and (expected != "complete" or state["exit"] == 0)
            and state["split"] == side and state["phase"] == phase and state["released"]
            and state["releaseSeconds"] <= 10 and state["capture"] == capture(), "Incomplete phase")
    require(state["initial"] >= START and state["peak"] <= 11*GIB and state["minHost"] >= 4*GIB
            and state["spent"]+state["elapsed"] <= BUDGET and state["cold"] <= 120, "Budget")
    samples = read(out / "monitor.json", state["monitor"])
    ts = [0, *[t for t, _ in samples], state["elapsed"]]
    require(len(samples) == state["samples"] > 0 and min(state["initial"], *[s[1] for s in samples])
            == state["minFree"] >= RESERVE and all(0 <= b-a <= MAX_GAP for a, b in zip(ts, ts[1:])),
            "Monitoring gap")
    events = out / "events.jsonl"
    require(sha(events) == state["events"], "Events changed")
    rows = [json.loads(line) for line in events.read_bytes().splitlines()]
    first = rows[0]
    require(first["event"] == "ready" and first["limit"] == budget(min(first["cuda"], first["nvml"]))
            and first["signature"] == state["capture"] and first["free"] >= RESERVE, "Bad startup")
    require(first["tableBytes"] == 622329856 and first["resident"] <= first["limit"], "Placement")
    require(rows[-1]["event"] == {"cancel":"checkpoint", "pause":"pause", "complete":"done"}[expected],
            "Bad terminal event")
    call = None
    returns = []
    intervals = []
    start = first["time"] - state["cold"]
    last = start
    for r in rows:
        require(last <= r["time"] <= start + state["elapsed"] + 1e-6, "Unreliable event time")
        last = r["time"]
        require(r["event"] not in ("failure", "low"), "Protection event")
        if r["event"] == "call":
            require(call is None, "Overlapping calls")
            call = r["time"]
            mode = r["mode"]
        elif r["event"] == "return":
            require(call and 0 <= r["time"]-call <= 15 and r["free"] >= RESERVE and
                    0 < r["allocated"] <= r["peak"] <= first["limit"] <= CAP, "Unsafe inference")
            returns.append(r)
            intervals.append([call, r["time"], mode])
            call = None
    require(call is None and (returns or pause), "Missing inference")
    state.update(start=start, calls=len(returns), intervals=intervals,
                 observations=[r for r in rows if r["event"] in ("index", "cost", "response", "diagnostic")],
                 devicePeak=max((r["peak"] for r in returns), default=first["resident"]),
                 allocatorLimit=first["limit"])
    return state


def verify_history(side, phases):
    completed, spent = [], 0
    for step in phases:
        check_order(side, completed, step["phase"])
        require(step["spent"] == spent and step["elapsed"] > 0, "Elapsed history mismatch")
        spent += step["elapsed"]
        if step["status"] != "pause":
            completed.append(step["phase"])
    require(completed[-1] == "diagnostic" and spent <= BUDGET, "Underreported budget")
    return spent


def check_build_clock(step):
    # Each cost closes a contiguous set of video/static calls in this process.
    start = step["start"] + step["cold"]
    cursor = 0
    for cost in step["observations"]:
        if cost["event"] != "cost":
            continue
        stop = cost["time"]
        begin = stop - cost["elapsed"]
        require(start <= begin <= stop <= step["start"] + step["elapsed"] + 1e-6,
                "Build costs exceed process clock")
        count = 2*cost["commits"]
        calls = step["intervals"][cursor:cursor+count]
        require(len(calls) == count and all(begin-1e-4 <= a <= b <= stop for a,b,_ in calls),
                "Build cost does not cover the timed calls")
        for mode in (VIDEO, STATIC):
            observed = sum(b-a for a,b,m in calls if m == mode)
            require(observed <= cost["timings"][mode], "Unreported inference time")
        start, cursor = stop, cursor+count
    require(cursor == len(step["intervals"]), "Unaccounted build work")


def costs(attempts, width, expected):
    for attempt in attempts:
        check_build_clock(attempt)
    records = [r for step in attempts for r in step["observations"]
               if r["event"] == "cost" and r["width"] == width]
    require(sum(r["commits"] for r in records) == expected, "Lost window costs")
    for r in records:
        require(0 <= sum(r["timings"].values()) <= r["elapsed"]
                and all(math.isfinite(t) and t >= 0 for t in r["timings"].values()), "Invalid build timing")
    return dict(elapsed=sum(r["elapsed"] for r in records),
                timings={k:sum(r["timings"][k] for r in records) for k in ("decode","video","static","write")})


def checked_response(record, interval, observed, previous=0):
    before, after, mode = interval
    require(mode == "text" and previous <= record["start"] <= before < after <= record["time"] <= observed,
            "Query not aligned with the inference log")
    for info in record["responses"].values():
        require(after-before <= info["elapsed"] <= record["time"]-record["start"] + 1e-6,
                "Invalid response timing")
    # The wall-clock interval covers all configurations. Per-mode elapsed shares
    # text encoding and is only a breakdown, never an independent wall clock.
    parts = [info["elapsed"] for info in record["responses"].values()]
    require(sum(t-min(parts) for t in parts)+min(parts) <= record["time"]-record["start"]+1e-6,
            "Rank time exceeds the query interval")
    return record


def replay(root, side):
    data = plan(root, side)
    lock = admission_lock(root) if side == "acceptance" else None
    widths = [lock["width"]] if lock else WIDTHS
    cuts = [lock["cut"]] if lock else [.3, .5]
    index = audit_phase(root, side, "index")
    query = audit_phase(root, side, "query")
    cancel = audit_phase(root, side, "cancel") if side == "calibration" else None
    folder = root / (side + "-run-query")
    pauses = [audit_phase(root, side, "index", p) for p in sorted(root.glob(side + "-pause-*"))]
    attempts = ([cancel] if cancel else []) + pauses + [index]
    duration = verify_history(side, attempts + [query, audit_phase(root, side, "diagnostic")])
    summary = dict(index=index, query=query, cancel=cancel, pauses=pauses, widths={}, total=duration)
    cached = 0
    for step in attempts:
        require(sum(step["prefix"].values()) == cached and step["calls"] % 2 == 0,
                "Incomplete checkpoint or unexpected cache hit")
        cached += step["calls"] // 2
        require(sum(r["commits"] for r in step["observations"] if r["event"] == "cost") == step["calls"]//2
                and [x[2] for x in step["intervals"]] == [VIDEO, STATIC] * (step["calls"]//2),
                "Incomplete timing history")
    queries = []
    databases = {}
    observations = [r for r in index["observations"] if r["event"] == "index"]
    require([r["width"] for r in observations] == list(widths), "Index metadata not bound")
    for width, observation in zip(widths, observations, strict=True):
        meta = read(root / (side + "-run-index") / f"{width}.json", observation["sha"])
        file = root / f"{side}-{width}.sqlite"
        require(sha(file) == meta["sha"] and meta["signature"] == capture()
                and file.stat().st_size == meta["bytes"], "Index changed")
        rows = window_set(data, width)
        require(meta["count"] == len(rows), "Index size")
        meta.update(costs(attempts, width, len(rows)))
        db = sqlite3.connect(file.as_uri() + "?mode=ro", uri=True)
        try:
            require(db.execute("pragma integrity_check").fetchone() == ("ok",), "Corrupt database")
            vectors = dict(db.execute("SELECT id, vector FROM vectors"))
        finally:
            db.close()
        require(len(vectors) == 2 * len(rows), "Invalid index size")
        for mode in (VIDEO, STATIC):
            databases[width, mode] = np.stack([
                np.frombuffer(vectors[cache_key(row, mode, meta["signature"])], dtype="<f4") for row in rows
            ])
        summary["widths"][width] = dict(meta=meta, rows=rows)
    require(cached == sum(len(v["rows"]) for v in summary["widths"].values()), "Count drift")
    require(query["calls"] == 4 * len(data["queries"]), "Query attempts")
    require(len(query["observations"]) == query["calls"], "Missing response trace")
    for j, q in enumerate(data["queries"]):
        trials = []
        for trial in range(4):
            n = trial*len(data["queries"]) + j
            event = query["observations"][n]
            require((event["event"], event["index"], event["trial"]) == ("response", j, trial), "Trial order")
            record = read(folder / f"q{j}-{trial}.json", event["sha"])
            previous = query["observations"][n-1]["time"] if n else query["start"]+query["cold"]
            trials.append(checked_response(record, query["intervals"][n], event["time"], previous))
        first = trials[0]
        require(all(q["id"] == r["id"] and r["vector"] == first["vector"] for r in trials),
                "Warm query or order changed")
        comparisons = {}
        for (width, mode), vectors in databases.items():
            scores = vectors @ np.asarray(first["vector"], dtype=np.float32)
            for cut in cuts:
                key = f"{width}-{mode}-{cut}"
                response = first["responses"][key]
                require(np.isfinite(scores).all() and np.allclose(scores, response["scores"], atol=1.e-6),
                        "Score drift")
                replay = rank(summary["widths"][width]["rows"], response["scores"], cut)
                replay["parents"] = {str(k): v for k, v in replay["parents"].items()}
                expected = [i for i in replay["kept"] if response["scores"][i] >=
                            (lock["floors"][mode] if lock else 0)][:24]
                require(expected == response["display"], "Live response drift")
                for trial in trials:
                    record = trial["responses"][key]
                    require(all(record[k] == v for k, v in replay.items())
                            and record["display"] == expected and record["scores"] == response["scores"],
                            "Ranking or repeated output changed")
                comparisons[key] = dict(**response,
                    warm=[1000*(r["time"]-r["start"]) for r in trials[1:]],
                    componentMs=[1000*r["responses"][key]["elapsed"] for r in trials[1:]])
        queries.append(dict(id=q["id"], batchWaitMs=1000*(first["time"]-query["start"]), responses=comparisons))
    summary.update(queries=queries, capture=capture())
    return summary


def diagnostic(root, side):
    state = audit_phase(root, side, "diagnostic")
    event, = state["observations"]
    require(event["event"] == "diagnostic", "Missing diagnostic event")
    vectors = read(root / (side + "-run-diagnostic/diagnostic.json"), event["sha"])
    spans = read(root / (side + "-spans.json"), event["spans"])
    require(len(vectors) == state["calls"] == len(spans)*4, "Diagnostic count")
    db = sqlite3.connect((root.resolve() / f"{side}-diagnostic.sqlite").as_uri() + "?mode=ro", uri=True)
    try:
        cache = {k:(value, digest) for k, value, digest in db.execute("SELECT id,vector,digest FROM vectors")}
    finally:
        db.close()
    require(len(cache) == len(vectors), "Diagnostic cache count")
    table = {}
    signature = capture()
    for x in vectors:
        r, mode = x["row"], x["mode"]
        require(mode in MODES and r in spans and x["frameOrder"] == order(r, mode)
                and x["key"] == cache_key(r, mode, signature), "Wrong diagnostic key")
        v = np.asarray(x["vector"])
        value, digest = cache[x["key"]]
        require(v.astype("<f4").tobytes() == value and hashlib.sha256(value).hexdigest() == digest,
                "Diagnostic cache mismatch")
        require(v.shape == (2048,) and abs(np.linalg.norm(v)-1) < 1e-5, "Invalid diagnostic vector")
        table[x["key"]] = v
    require(len(table) == len(vectors), "Aliased diagnostics")
    return table


def wire(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf8")


if __name__ == "__main__":
    root, side = Path(sys.argv[1]).resolve(), sys.argv[2]
    space(root, 64)
    summary = replay(root, side)
    save(root / (side + "-ranks.json"), summary)
    print(side, "replayed all first and warm queries", summary["query"]["calls"])
