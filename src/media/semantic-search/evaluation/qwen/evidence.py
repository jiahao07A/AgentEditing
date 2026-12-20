"""Reconstruct the claims made by a probe from immutable captures."""
import json
import math

from budget import BATCH, COLD, SINGLE, TOTAL
from contract import digest, validate_binding
from gpu_budget import RESERVE, MAX_GAP, allocator_limit, start_bytes


def check(ok, reason):
    if not ok:
        raise ValueError(reason)


def cosine(a, b):
    check(len(a) == len(b) == 2048 and all(map(math.isfinite, a + b)), "invalid vector")
    length = math.hypot(*a) * math.hypot(*b)
    check(math.isfinite(length) and length > 0, "bad norm")
    return math.sumprod(a, b) / length


def input_fields(row):
    return tuple(row.get(k) for k in ("pts", "modelIds", "timeTokens", "metadata", "tokens", "grid",
                                      "contract", "clipHash", "tokenHash", "tensorHash"))


def check_repeats(events):
    first = {}
    for row in events:
        if row["event"] != "result":
            continue
        key = row["mode"], row["frames"], row["variant"]
        prev = first.setdefault(key, row)
        check(input_fields(row) == input_fields(prev), "repeat input changed")
        if "score" in row:
            diff = abs(row["score"] - prev["score"])
            check(diff <= .0001 and abs(diff - row["repeatDiff"]) < 1e-7, "score drift")
            if "output" in row:
                check(row["output"] == [row["score"]], "score disagrees with output")
        elif "output" in row:
            values = row["output"]
            score = cosine(values, prev["output"])
            check(score >= .99999 and abs(score - row["repeatCos"]) <= 2e-6, "embedding drift")
            norm = math.hypot(*values)
            check(abs(norm - row["norm"]) < 2e-6, "norm changed")
            normalized = math.hypot(*(v / norm for v in values))
            check(abs(normalized - row["fp32Norm"]) <= 2e-6, "normalization changed")
    return first


def verify_resource_log(status, ready, data):
    readings = [json.loads(line) for line in data.splitlines()]
    check(len(readings) == status["samples"], "monitor sample count")
    if not readings:
        check(status["status"] == "monitor", "missing monitor samples")
        return
    times, free = zip(*readings)
    gaps = [b - a for a, b in zip((0, *times), (*times, status["elapsed"]))]
    check(all(math.isfinite(g) and g >= 0 for g in gaps), "invalid monitoring timestamps")
    check(all(isinstance(f, int) and f >= 0 for f in free), "invalid memory reading")
    check(status["minVram"] == min(status["initialVram"], *free), "incorrect minimum VRAM")
    if status["status"] == "complete":
        check(max(gaps) <= MAX_GAP, "unobserved GPU interval")
        check(status["minVram"] >= RESERVE, "GPU reserve breached")
    if ready:
        free_at_load = min(ready["cudaFree"], ready["nvmlFree"])
        check(ready["contextFree"] == free_at_load, "inconsistent GPU memory sources")
        check(status["initialVram"] >= start_bytes(status["profile"])
              and ready["allocatorLimit"] == allocator_limit(status["profile"], free_at_load),
              "incorrect allocation limit")


def verify_contract(folder, status, events, raw):
    manifest = json.loads((folder / "binding.json").read_text(encoding="utf8"))
    validate_binding(manifest, status)
    data = (folder / "resources.jsonl").read_bytes()
    check(digest(raw) == status["eventsHash"] and digest(data) == status["resourcesHash"],
          "observation checksum mismatch")
    ready = next((r for r in events if r["event"] == "ready"), None)
    if ready:
        check(events[0] is ready and ready["contract"] == status["contract"], "different runtime")
        check(ready["device"] == status["device"] and ready["profile"] == status["profile"]
              and ready["threads"] == manifest["threads"] and ready["dtype"] == manifest["precision"],
              "runtime mismatch")
        suffix = "+cu128" if status["device"] == "cuda" else "+cpu"
        for package in ("torch", "torchvision"):
            check(ready[package] == manifest["packages"][package] + suffix, "unexpected runtime version")
        check(abs(ready["time"] - status["start"] - status["cold"]) < .00001, "invalid cold timing")
    if status["device"] == "cuda":
        verify_resource_log(status, ready, data)
    if status["status"] == "complete":
        check(ready and status["cold"] <= COLD and status["exit"] == 0
              and status["previousSeconds"] + status["elapsed"] <= TOTAL, "invalid completion")
    previous = status["start"]
    start = batch = None
    for row in events:
        kind, t = row["event"], row["time"]
        check(previous <= t <= status["start"] + status["elapsed"] + .0001, "non-monotonic events")
        previous = t
        if kind == "start":
            check(start is None, "overlapping inputs")
            start = row
        elif kind in ("result", "blocked_video"):
            check(start and row["mode"] == start["mode"], "missing or inconsistent start")
            row["_duration"] = t - start["time"]
            start = None
            if kind == "result":
                check(ready and row["contract"] == status["contract"], "unbound result")
                check(0 <= row["variant"] < len(manifest["clips"]), "unknown clip")
                clip = manifest["clips"][row["variant"]]
                check(row["clipHash"] == clip["sha256"] and row["pts"] ==
                      [clip["pts"][i] for i in row["supplied"]], "different source")
                check(row["total"] <= row["_duration"] + .0001, "result after recorded end")
                check(all(len(row[k]) == 64 for k in ("tensorHash", "tokenHash")), "missing input hash")
                check("output" in row, "output missing")
        elif kind == "batch":
            check(batch is None and start is None, "invalid batch start")
            batch = row
        elif kind == "end_batch":
            check(batch and start is None, "invalid batch end")
            batch = None
        elif kind == "done":
            check(row is events[-1] and start is None and batch is None, "premature completion")
        elif kind == "ready":
            check(row is ready, "duplicate ready")
        elif kind == "failure":
            check(status["status"] != "complete", "failed attempt marked complete")
        else:
            check(kind == "inference" and status["task"] == "cancel", "unexpected event")
    check_repeats(events)


def eligible_events(events, status):
    """Exclude the whole affected trial, even when end_batch raced the watchdog."""
    active = None
    started = None
    deadline = None
    if status.get("schema") == 2 and status["task"] in ("inputs", "single", "scale"):
        previous = status["previousSeconds"]
        check(0 <= previous < TOTAL, "invalid cumulative budget")
        deadline = status["start"] + (TOTAL - previous)
    for i, event in enumerate(events):
        kind = event["event"]
        if deadline is not None and event["time"] > deadline:
            check(status["status"] != "complete", "elapsed budget marked complete")
            # Preserve prior results for diagnostics. Without end_batch this trial cannot count.
            return events[:i]
        if kind == "batch":
            active = i
        elif kind == "start":
            started = event.get("time")
        late = False
        if kind in ("result", "blocked_video"):
            late = event.get("total", 0) > SINGLE
            if started is not None:
                late |= event["time"] - started > SINGLE
            started = None
        if kind == "end_batch" and active is not None:
            late |= event["time"] - events[active]["time"] > BATCH
        if late:
            check(status["status"] != "complete", "late result marked complete")
            return events[:i]
        if kind == "end_batch":
            active = None
    return events
