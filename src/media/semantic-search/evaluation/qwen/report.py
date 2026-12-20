"""Validate completed observations and report observed (not extrapolated) timings."""
import argparse
import itertools
import json
import math
from collections import defaultdict
from pathlib import Path

from evidence import check, check_repeats, eligible_events, input_fields, verify_contract
from gpu_budget import RESERVE, allocator_limit, start_bytes

STAGES = ("decode", "preprocess", "inference", "total")


def quantiles(values):
    values = sorted(values)
    check(values and all(math.isfinite(v) and v >= 0 for v in values), "invalid measurement")
    return [values[math.ceil(p * len(values)) - 1] for p in (.5, .95)]


def validate(row, group):
    mode, n = row["mode"], row["frames"]
    check(mode in {"file", "ordered", "reverse", "uniform", "repeat", "single", "uri"}, "unknown mode")
    check((n in (4, 8, 16) if mode in ("file", "uri") else n == (1 if mode == "single" else 4)),
          "unexpected frame count")
    ids = [round(i * 31 / (n - 1)) for i in range(n)] if n > 1 else [0]
    if mode == "uniform":
        ids = [0, 8, 16, 24]
    if mode == "repeat":
        ids = [0] * 4
    if mode == "reverse":
        ids.reverse()
    check(row["supplied"] == ids and row["pts"] == [i / 8 for i in ids], "source mismatch")
    padded = ids if n > 1 else ids * 2
    check(padded == row["modelIds"] == row["processorIds"], "frame mismatch")
    check(row["grid"] == [[len(padded) // 2, 16, 32]], "grid mismatch")
    meta = row["metadata"]
    indices, fps, count = (ids, 8, 32) if mode in ("file", "uri") else (list(range(len(padded))), 2, len(padded))
    check((meta["frames_indices"], meta["fps"], meta["total_num_frames"]) == (indices, fps, count),
          "metadata mismatch")
    stamps = [f"{(a+b)/(2*fps):.1f}" for a, b in zip(indices[::2], indices[1::2])]
    check(row["timeTokens"] == stamps, "time mismatch")
    check(all(math.isfinite(row[s]) and row[s] >= 0 for s in STAGES), "stage time invalid")
    check(abs(sum(row[s] for s in STAGES[:3]) - row["total"]) < 1e-5, "stage totals differ")
    if group == "E":
        check(0 <= row["score"] <= 1 and row["repeatDiff"] <= .0001, "score changed")
    else:
        check(group == "F" and row["dims"] == 2048 and .99999 <= row["repeatCos"] <= 1.00001
              and math.isfinite(row["norm"]) and row["norm"] > 0
              and abs(row["fp32Norm"] - 1) <= .0001, "embedding changed")


def read_attempt(folder):
    status = json.loads((folder / "status.json").read_text(encoding="utf8"))
    check(status["released"] and status["release"] <= 10, "worker process not released")
    raw = (folder / "events.jsonl").read_bytes()
    # A terminating watchdog can interrupt the last write. Never score a partial line.
    if not raw.endswith(b"\n") and raw:
        check(status["status"] != "complete", "truncated log")
        raw = raw[:raw.rfind(b"\n") + 1]
    events = [json.loads(line) for line in raw.splitlines()]
    if status.get("schema") == 2:
        verify_contract(folder, status, events, (folder / "events.jsonl").read_bytes())
    else:
        check("contract" not in status and not (folder / "binding.json").exists(), "missing schema")
        check_repeats(events)
    return status, eligible_events(events, status)


def summarize(folder):
    status, events = read_attempt(folder)
    check(status["status"] in {"complete", "single", "batch", "elapsed", "memory", "cold", "vram", "monitor"},
          "failed attempt")
    check(status["task"] == "scale", "expected a scale run")
    if status["status"] == "complete":
        check(status.get("exit") == 0, "nonzero exit marked complete")
    events = eligible_events(events, status)
    batches = defaultdict(list)
    samples = defaultdict(list)
    all_results = []
    blocked = []
    active = None
    for event in events:
        kind = event["event"]
        if kind == "blocked_video":
            blocked.append(event["mode"])
        elif kind == "batch":
            check(active is None, "overlapping batches")
            active = event
            rows = []
        elif kind == "result":
            validate(event, status["group"])
            all_results.append(event)
            if active:
                check(event["mode"] == "file" and event["frames"] == active["n"]
                      and event["variant"] == len(rows), "batch input mismatch")
                rows.append(event)
            if event["variant"] == 0 and (active is None or active["count"] == 1):
                samples[event["mode"], event["frames"]].append(event)
        elif kind == "end_batch":
            check(active and len(rows) == active["count"], "incomplete batch")
            key = active["count"], active["n"]
            check(active["trial"] == len(batches[key]), "duplicate or missing trial")
            metrics = {s: sum(r[s] for r in rows) for s in STAGES[:3]}
            metrics["total"] = event["time"] - active["time"]
            check(metrics["total"] >= sum(r["total"] for r in rows) - .0001, "invalid elapsed time")
            batches[key].append(metrics)
            active = None
    if status["status"] == "complete":
        check(active is None and events[-1]["event"] == "done", "missing completion")
        check(all(len(batches[c, f]) == 3 for c in (1, 5, 15, 20) for f in (4, 8, 16)),
              "missing cell")
    if samples:
        check(blocked == ["uri", "bad"] or (blocked == ["bad"] and len(samples["uri", 4]) == 1),
              "unverified text fallback")
    if any(count > 1 for count, _ in batches) or status["status"] == "complete":
        for mode in ("ordered", "reverse", "repeat", "single", "uniform"):
            check(len(samples[mode, 1 if mode == "single" else 4]) == 3, "missing input comparison")
    cells = []
    for (count, frames), trials in batches.items():
        cells.append(dict(count=count, frames=frames, trials=len(trials),
                          **{s: quantiles(t[s] for t in trials) for s in STAGES}))
    modes = []
    for (mode, frames), trials in samples.items():
        first = trials[0]
        info = {k: first[k] for k in ("mode", "frames", "modelIds", "pts", "metadata", "timeTokens")}
        info.update(trials=len(trials), total=quantiles(r["total"] for r in trials))
        if status["group"] == "E":
            info["score"] = first["score"]
        else:
            info["norm"] = first["norm"]
        modes.append(info)
    result = dict(status=status, cells=cells, modes=modes, blocked=blocked, observations=len(all_results))
    if active:
        result["interrupted"] = dict(count=active["count"], frames=active["n"],
                                     completed=len(rows), trial=active["trial"] + 1)
    if all_results:
        if status.get("device") == "cuda":
            ready = next(r for r in events if r["event"] == "ready")
            check(ready["device"] == "cuda" and ready["profile"] == status["profile"],
                  "unexpected device or profile")
            limit = allocator_limit(status["profile"], ready["contextFree"])
            check(status["initialVram"] >= start_bytes(status["profile"])
                  and ready["allocatorLimit"] == limit, "incorrect allocator limit")
            if status["status"] == "complete":
                check(status["samples"] > 0 and status["minVram"] >= RESERVE,
                      "unverified VRAM reserve")
            check(all(0 < r["allocatedPeak"] <= r["devicePeak"] <= limit
                      and r["deviceFree"] >= RESERVE for r in all_results), "VRAM limit exceeded")
            result.update(devicePeak=max(r["devicePeak"] for r in all_results), allocatorLimit=limit,
                          allocatedPeak=max(r["allocatedPeak"] for r in all_results),
                          deviceFree=min(r["deviceFree"] for r in all_results))
        if status["group"] == "F":
            result.update(maxNormError=max(abs(r["norm"] - 1) for r in all_results),
                          maxCorrectedNormError=max(abs(r["fp32Norm"] - 1) for r in all_results),
                          minRepeatCos=min(r["repeatCos"] for r in all_results))
        else:
            result.update(maxScoreDiff=max(r["repeatDiff"] for r in all_results))
    return result


def compare(cpu, gpu):
    def outputs(folder, device):
        status, events = read_attempt(folder)
        check(status.get("device", "cpu") == device and status.get("precision") == "bfloat16",
              "expected CPU and CUDA BF16")
        result = {}
        for r in events:
            if (r["event"] == "result" and "output" in r and r["variant"] == 0
                    and r["frames"] in (1, 4)):
                validate(r, status["group"])
                key = r["mode"]
                result.setdefault(key, r)
                if status["group"] == "E":
                    check(abs(r["output"][0] - result[key]["output"][0]) <= .0001, "score drift")
                else:
                    x, y = r["output"], result[key]["output"]
                    check(math.sumprod(x, y) >= .99999 * math.sqrt(math.sumprod(x, x) * math.sumprod(y, y)),
                          "embedding drift")
        return status["group"], result

    group, a = outputs(cpu, "cpu")
    other, b = outputs(gpu, "cuda")
    modes = {"file", "ordered", "reverse", "repeat", "single", "uniform"}
    check(group == other and modes <= a.keys() and modes <= b.keys(), "incomplete comparison")
    differences = {}
    for mode in sorted(modes):
        left = a[mode]
        right = b[mode]
        check(input_fields(left) == input_fields(right), f"different input: {mode}")
        x, y = left["output"], right["output"]
        check(len(x) == len(y) == (1 if group == "E" else 2048), "wrong dimension")
        if group == "E":
            differences[mode] = abs(x[0] - y[0])
        else:
            differences[mode] = math.sumprod(x, y) / math.sqrt(math.sumprod(x, x) * math.sumprod(y, y))
    return differences


def compare_cost(cpu, gpu):
    def full_cells(report):
        return {(c["count"], c["frames"]): c["total"] for c in report["cells"] if c["trials"] == 3}
    a, b = full_cells(cpu), full_cells(gpu)
    return [dict(count=k[0], frames=k[1], p50=a[k][0] / b[k][0], p95=a[k][1] / b[k][1])
            for k in sorted(a.keys() & b.keys())]


def compare_inputs(cpu, gpu):
    def records(folder):
        _, events = read_attempt(folder)
        return check_repeats(events)

    a, b = records(cpu), records(gpu)
    keys = sorted(a.keys() & b.keys())
    check(keys, "no shared candidates")
    deltas = []
    for key in keys:
        check(input_fields(a[key]) == input_fields(b[key]), f"input differs at {key}")
        if "score" in a[key]:
            deltas.append(abs(a[key]["score"] - b[key]["score"]))
    result = dict(sharedInputs=len(keys))
    if all("output" in a[k] and "output" in b[k] for k in keys) and not deltas:
        from evidence import cosine
        cosines = [cosine(a[k]["output"], b[k]["output"]) for k in keys]
        result.update(minCosine=min(cosines), belowThreshold=sum(v < .99 for v in cosines))
    if deltas:
        result.update(maxAbsDifference=max(deltas), meanAbsDifference=sum(deltas) / len(deltas),
                      aboveThreshold=sum(v > .02 for v in deltas))
        # Compare only distinct clips evaluated with the same number of frames.
        # Do not turn ties into wins by using candidate IDs as a tie-breaker.
        result["ordering"] = []
        for n in (4, 8, 16):
            clips = [k for k in keys if k[:2] == ("file", n)]
            if len(clips) < 2:
                continue
            pairs = [(a[i]["score"] - a[j]["score"], b[i]["score"] - b[j]["score"])
                     for i, j in itertools.combinations(clips, 2)]
            result["ordering"].append(dict(frames=n, candidates=len(clips), pairs=len(pairs),
                                           reversed=sum(x * y < 0 for x, y in pairs),
                                           tiedEither=sum(x * y == 0 for x, y in pairs)))
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("attempt", type=Path)
    parser.add_argument("--compare", type=Path)
    args = parser.parse_args()
    report = summarize(args.attempt)
    if args.compare:
        report["comparison"] = compare(args.attempt, args.compare)
        report["accelerator"] = summarize(args.compare)
        report["speedup"] = compare_cost(report, report["accelerator"])
        report["paired"] = compare_inputs(args.attempt, args.compare)
    print(json.dumps(report, ensure_ascii=False, allow_nan=False))
