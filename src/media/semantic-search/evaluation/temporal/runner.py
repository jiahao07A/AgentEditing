"""Supervised Windows GPU phases. The editor and its stores are never loaded."""
import json
import os
import sqlite3
from pathlib import Path
import subprocess
import sys
from time import perf_counter as clock, sleep

import psutil
from protocol import BUDGET, GIB, HERE, WIDTHS, VIDEO, STATIC, budget, cache_key, capture, plan, window_set
from protocol import admission_lock, check_order, space
from gpu_budget import Sampler, monitoring, RESERVE, MAX_GAP
from isolation import ProbeJob, exclusive, finish_job
from sources import verify
from windows import read, require, save, sha


def prefix(root, side, signature):
    data = plan(root, side)
    counts = {}
    for width in WIDTHS:
        path = root / f"{side}-{width}.sqlite"
        if not path.exists():
            continue
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
        try:
            require(db.execute("pragma integrity_check").fetchone() == ("ok",), "Corrupt cache")
            rows = db.execute("SELECT id,vector,digest FROM vectors").fetchall()
        finally:
            db.close()
        import hashlib
        require(all(len(value) == 8192 and hashlib.sha256(value).hexdigest() == h for _, value, h in rows),
                "Corrupt checkpoint")
        expected = window_set(data, width)[:len(rows)//2]
        require({r[0] for r in rows} == {cache_key(row, mode, signature)
                for row in expected for mode in (VIDEO, STATIC)}, "Non-contiguous window cache")
        counts[str(width)] = len(expected)
    return counts


def admit(root, runtime, split, phase):
    require(root.is_dir() and root.parent == runtime.parent and root != runtime
            and not root.is_relative_to(HERE.parents[4]), "Use a separate evaluation directory")
    require(Path(sys.prefix).resolve() == (runtime / "venv").resolve(), "Use #10 venv")
    plan(root, split)
    require(psutil.virtual_memory().available >= 12 * GIB, "Insufficient RAM")
    space(root, 256 if phase == "query" else 96)
    require((runtime / "accelerator").resolve().parent == runtime, "Unexpected CUDA directory")
    verify(runtime, "F")
    signature = capture()
    if split == "acceptance":
        admission_lock(root)
    history = []
    for p in [*root.glob(split + "-run-*"), *root.glob(split + "-pause-*")]:
        require((p / "status.json").is_file(), "Interrupted supervisor requires review")
        state = read(p / "status.json")
        require(state["status"] in ("complete", "cancel", "pause") and state["released"], "Stopped by budget or fault")
        require(state["capture"] == signature and state["split"] == split
                and state["lock"] == (os.environ["AE_TEMPORAL_LOCK"] if split == "acceptance" else None),
                "Experiment changed")
        expected = ("index" if state["status"] == "pause" else p.name.removeprefix(split+"-run-"))
        require(state["phase"] == expected and (state["status"] == "cancel") == (expected == "cancel")
                and sha(p/"events.jsonl") == state["events"] and sha(p/"monitor.json") == state["monitor"],
                "Previous phase changed")
        history.append(state)
    history.sort(key=lambda s:s["spent"])
    spent = 0
    for s in history:
        require(s["spent"] == spent and s["elapsed"] > 0, "Invalid attempt history")
        spent += s["elapsed"]
    require(spent < BUDGET, "Side time budget used")
    complete = [s["phase"] for s in history if s["status"] != "pause"]
    check_order(split, complete, phase)
    pauses = [s for s in history if s["status"] == "pause"]
    if phase == "index":
        require(len(pauses) < 4, "Repeated memory pressure")
    if phase == "query":
        out = root / (split + "-run-index")
        records = [json.loads(line) for line in (out/"events.jsonl").read_bytes().splitlines()]
        for record in records:
            if record["event"] == "index":
                meta = read(out / f"{record['width']}.json", record["sha"])
                require(meta["sha"] == sha(root/f"{split}-{record['width']}.sqlite"), "Index drift")
    return signature, spent, len(pauses)


def supervise(runtime, source, root, split, phase):
    signature, spent, pauses = admit(root, runtime, split, phase)
    cached = prefix(root, split, signature) if phase in ("cancel", "index") else {}
    if not pauses and phase in ("cancel", "index"):
        require(cached == ({"2000": 1} if phase == "index" and split == "calibration" else {}),
                "Unexpected cache at startup")
    uuid = subprocess.check_output(["nvidia-smi", "--id=0", "--query-gpu=uuid",
                                    "--format=csv,noheader"], text=True, timeout=10).strip()
    require(uuid.startswith("GPU-") and "\n" not in uuid, "Unknown card")
    with monitoring(runtime, "low", expected_uuid=uuid) as (read_free, initial, _):
        budget(initial)  # #12 explicitly overrides the #10 startup rule, never its reserve.
        out = root / (split + "-run-" + phase)
        out.mkdir()
        events = out / "events.jsonl"
        state = dict(phase=phase, split=split, capture=signature, spent=spent, initial=initial, prefix=cached,
                     lock=os.environ["AE_TEMPORAL_LOCK"] if split == "acceptance" else None,
                     status="error", peak=0, minHost=psutil.virtual_memory().available)
        save(out / "start.json", state)
        args = [sys.executable, "-I", "-B", "-u", str(HERE / "measure.py"),
                str(runtime), str(source), str(root), split, phase, uuid, signature, out.name]
        with events.open("xb") as stdout, (out / "errors.log").open("xb") as stderr:
            start = clock()
            next_disk_check = start
            sampler = Sampler(read_free, start)
            job = ProbeJob(args, stdout, stderr)
            stop = None
            loaded = done = False
            call = None
            try:
                sampler.thread.start()
                with events.open("rb") as log:
                    fragment = b""
                    while True:
                        exited = job.child.poll() is not None
                        failure = sampler.check()
                        if failure:
                            stop = failure
                            break
                        lines = (fragment + log.read()).split(b"\n")
                        fragment = lines.pop()
                        for line in lines:
                            e = json.loads(line)
                            if e["event"] == "ready":
                                loaded = True
                                state["cold"] = e["time"] - start
                                require(state["cold"] <= 120, "Late startup")
                            elif e["event"] == "call":
                                call = e["time"]
                            elif e["event"] == "return":
                                require(call is not None and e["time"] - call <= 15, "Late inference")
                                call = None
                            elif e["event"] == "checkpoint":
                                print(split, phase, e["progress"], flush=True)
                                if phase == "cancel":
                                    stop = "cancel"
                            elif e["event"] == "done":
                                done = True
                            elif e["event"] == "pause" and phase == "index":
                                stop = "pause"
                            elif e["event"] == "failure":
                                stop = e["reason"]
                        now = clock()
                        if now >= next_disk_check:
                            try:
                                space(root, 32)
                            except OSError:
                                stop = "disk"
                            next_disk_check = now + .5
                        if not exited:
                            try:
                                tree = [job.process, *job.process.children(recursive=True)]
                                state["peak"] = max(state["peak"], sum(p.memory_info().rss for p in tree))
                            except psutil.NoSuchProcess:
                                pass
                        state["minHost"] = min(state["minHost"], psutil.virtual_memory().available)
                        if state["minHost"] < 4 * GIB or state["peak"] > 11 * GIB:
                            stop = "memory"
                        if (not loaded and now-start > 120) or (call and now-call > 15) or spent+now-start > BUDGET:
                            stop = "timeout"
                        if stop or exited:
                            break
                        sleep(.04)
                state["status"] = stop or ("complete" if loaded and done and not job.child.returncode else "error")
            finally:
                released, release_seconds, failure, ended = finish_job(job, sampler)
                if failure:
                    state["status"] = failure
                state.update(elapsed=ended-start, released=released, releaseSeconds=release_seconds,
                             exit=job.child.returncode, events=sha(events))
                save(out / "monitor.json", sampler.samples)
                samples = sampler.samples
                times = [0, *[t for t, _ in samples], state["elapsed"]]
                state.update(monitor=sha(out / "monitor.json"), samples=len(samples),
                             minFree=min([initial, *[x for _, x in samples]]),
                             maxGap=max(b-a for a, b in zip(times, times[1:])))
                if (state["maxGap"] > MAX_GAP or state["minFree"] < RESERVE or not released
                        or release_seconds > 10 or spent + state["elapsed"] > BUDGET):
                    state["status"] = "protection"
                if not sampler.thread.is_alive():
                    try:
                        state["freeAfterExit"] = read_free()
                        if state["freeAfterExit"] < RESERVE:
                            state["status"] = "vram"
                    except Exception:
                        state["status"] = "monitor"
                save(out / "status.json", state)
                print(json.dumps(state), flush=True)
        if state["status"] == "pause":
            out.rename(root / f"{split}-pause-{pauses+1}")
            raise SystemExit(3)
        require(state["status"] == ("cancel" if phase == "cancel" else "complete"), "Stopped")


if __name__ == "__main__":
    runtime, source, root = [Path(x).resolve(strict=True) for x in sys.argv[1:4]]
    side, task = sys.argv[4:]
    require(task in ("cancel", "index", "query", "diagnostic")
            and side in ("calibration", "acceptance"), "Invalid phase")
    with exclusive():
        supervise(runtime, source, root, side, task)
