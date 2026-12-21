"""Run a single isolated probe. The parent owns all limits and attempt logs."""
import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path
from time import perf_counter as clock, sleep

import psutil

from budget import space, COLD, SINGLE, BATCH, TOTAL, MIB
from contract import binding, identity
from isolation import ProbeJob, exclusive, finish_job

from sources import verify, verify_file
from gpu_budget import RESERVE, Sampler, monitoring, start_bytes

GIB = 1024 ** 3
HERE = Path(__file__).resolve().parent


def preflight(root, available):
    if available < 12 * GIB:
        raise MemoryError("initial-free")
    space(root, 64 * MIB)


def gpu_preflight(profile="standard"):
    free = subprocess.check_output([
        "nvidia-smi", "--id=0", "--query-gpu=memory.free", "--format=csv,noheader,nounits",
    ], text=True, timeout=10)
    required = start_bytes(profile) // (1024 ** 2)
    if int(free.strip()) < required:
        raise MemoryError(f"CUDA needs {required} MiB free, found {free.strip()} MiB")


def fault_checks(root, group, out):
    from sources import LOCK
    size, digest = LOCK[group]["files"]["model.safetensors"]
    bad = out / "invalid.safetensors"
    bad.write_bytes(b"not a model")
    for label, operation, expected in (
        ("missing", lambda: verify_file(out / "missing.safetensors", digest, size), FileNotFoundError),
        ("truncated", lambda: verify_file(bad, digest, size), ValueError),
        ("digest", lambda: verify_file(bad, digest, bad.stat().st_size), ValueError),
        ("memory", lambda: preflight(root, GIB), MemoryError),
    ):
        try:
            operation()
        except expected:
            print("blocked", label, flush=True)
        else:
            raise AssertionError(label)


def reviewed_bootstrap(attempt, result):
    # An explicit, source-bound disposition can clear a failed pre-load fault test only.
    if (result["task"] not in ("stall", "cancel") or result["status"] != "error"
            or result.get("cold") is not None or not result["released"] or result["release"] > 10):
        return False
    note = attempt / "bootstrap-review.json"
    if not note.is_file():
        return False
    review = json.loads(note.read_text(encoding="utf8"))
    events = (attempt / "events.jsonl").read_text(encoding="utf8").splitlines()
    event = json.loads(events[0]) if len(events) == 1 else {}
    manifest = json.loads((attempt / "binding.json").read_text(encoding="utf8"))
    return (event.get("event") == "failure" and event.get("exception") == "ValueError"
            and digest_file(attempt / "events.jsonl") == result["eventsHash"]
            and review["statusHash"] == digest_file(attempt / "status.json")
            and identity(manifest) == result["contract"] and bool(review["reason"].strip())
            and manifest["files"]["worker.py"] != review["fixedWorker"]
            and review["fixedWorker"] == digest_file(HERE / "worker.py"))


def previous_time(directory, group, device, task):
    spent = 0
    for attempt in directory.glob(f"{group}-{device}-*"):
        if not attempt.is_dir():
            continue
        status = attempt / "status.json"
        if not status.is_file():
            raise RuntimeError(f"Unresolved interrupted attempt {attempt.name}")
        r = json.loads(status.read_text(encoding="utf8"))
        if r["device"] != device or r["group"] != group:
            raise ValueError("Attempt identity mismatch")
        fault = r["task"] in ("stall", "cancel")
        expected = {"stall": "timeout", "cancel": "cancel"}.get(r["task"], "complete")
        if (r["status"] != expected or not r["released"] or not 0 <= r["release"] <= 10
                or (not fault and r["exit"] != 0)):
            if reviewed_bootstrap(attempt, r):
                continue
            raise RuntimeError(f"Earlier attempt stopped: {attempt.name} ({r['status']})")
        if not fault:
            spent += r["elapsed"]
    if task not in ("cancel", "stall") and spent >= TOTAL:
        raise RuntimeError("Measurement time exhausted for this model and device")
    return spent


def digest_file(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def supervise(root, group, task, out, precision, device, profile, monitor, spent, contract):
    measuring = task not in ("cancel", "stall")
    log = out / "events.jsonl"
    trace = out / "resources.jsonl"
    peak = 0
    minimum = psutil.virtual_memory().available
    stop = None
    current = batch = ready = None
    done = False
    gpu = {}
    uuid = ""
    if monitor:
        read_free, initial, uuid = monitor
        gpu = dict(initialVram=initial, minVram=initial, samples=0)
    elif device == "cuda":
        raise RuntimeError("CUDA requires external monitoring")
    args = [sys.executable, "-I", "-u", "-B", str(HERE / "worker.py"), str(root),
            group, task, precision, device, profile, uuid, contract]
    with log.open("xb") as stdout, (out / "errors.log").open("xb") as stderr, \
            trace.open("x", encoding="utf8") as resource:
        start = clock()
        sampler = Sampler(read_free, start) if monitor else None
        job = ProbeJob(args, stdout, stderr)
        child, proc = job.child, job.process
        try:
            if sampler:
                sampler.thread.start()
            with log.open("rb") as stream:
                pending = b""
                while True:
                    exited = child.poll() is not None
                    if not exited:
                        try:
                            tree = [proc, *proc.children(recursive=True)]
                            peak = max(peak, sum(p.memory_info().rss for p in tree))
                        except psutil.NoSuchProcess:
                            pass
                    minimum = min(minimum, psutil.virtual_memory().available)
                    if sampler and (failure := sampler.check()):
                        stop = failure
                        break
                    lines = (pending + stream.read()).split(b"\n")
                    pending = lines.pop()
                    for line in lines:
                        entry = json.loads(line)
                        event = entry["event"]
                        t = entry["time"]
                        if event == "failure":
                            reason = entry["reason"]
                            stop = reason if reason in {"vram", "monitor", "oom", "memory"} else "error"
                            break
                        if event == "ready":
                            if entry["contract"] != contract:
                                raise ValueError("Contract changed")
                            ready = t - start
                            print(f"cold {ready:.2f}s", flush=True)
                            if ready > COLD:
                                stop = "cold"
                        elif event == "batch":
                            batch = t
                            if entry["trial"] == 0:
                                print(entry["n"], "frames x", entry["count"], flush=True)
                        elif event == "end_batch":
                            if t - batch > BATCH:
                                stop = "batch"
                            batch = None
                        elif event == "start":
                            current = t
                        elif event in ("result", "blocked_video"):
                            if t - current > SINGLE:
                                stop = "single"
                            current = None
                        elif event == "inference" and task == "cancel":
                            stop = "cancel"
                        elif event == "done":
                            done = True
                    now = clock()
                    if minimum < 4 * GIB or peak > 11 * GIB:
                        stop = "memory"
                    elif ready is None and now - start > (1 if task == "stall" else COLD):
                        stop = stop or ("timeout" if task == "stall" else "cold")
                    elif current and now - current > SINGLE:
                        stop = stop or "single"
                    elif batch and now - batch > BATCH:
                        stop = stop or "batch"
                    elif measuring and spent + now - start > TOTAL:
                        stop = stop or "elapsed"
                    if stop or exited:
                        break
                    sleep(.04)
        except BaseException:
            stop = "error"
            raise
        finally:
            released, release_seconds, failure, stopped = finish_job(job, sampler)
            stop = failure or stop
            if not released or release_seconds > 10:
                stop = "release"
            elif measuring and spent + stopped - start > TOTAL:
                stop = stop or "elapsed"
            result = dict(schema=2, contract=contract, group=group, task=task,
                          status=stop or ("complete" if done and child.returncode == 0 else "error"),
                          start=start, previousSeconds=spent, cold=ready, peak=peak, minFree=minimum,
                          elapsed=stopped-start, release=release_seconds, released=released,
                          exit=child.returncode, precision=precision, device=device, profile=profile)
            if monitor:
                for t, free in sampler.samples:
                    resource.write(json.dumps([t, free]) + "\n")
                    gpu["minVram"] = min(gpu["minVram"], free)
                    gpu["samples"] += 1
                try:
                    if not sampler.thread.is_alive():
                        gpu["freeAfterExit"] = read_free()
                        if gpu["freeAfterExit"] < RESERVE:
                            result["status"] = "vram"
                except Exception:
                    result["status"] = "monitor"
                result.update(gpu)
            resource.flush()
            result.update(eventsHash=digest_file(log), resourcesHash=digest_file(trace))
            part = out / "status.partial"
            part.write_text(json.dumps(result), encoding="utf8")
            part.rename(out / "status.json")
            print(result, flush=True)
    expected = {"stall": "timeout", "cancel": "cancel"}.get(task, "complete")
    if result["status"] != expected or not result["released"] or result["release"] > 10:
        raise SystemExit(2)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("group", choices=["F", "E"])
    parser.add_argument("task", choices=["inputs", "single", "scale", "cancel", "stall"])
    parser.add_argument("attempt")
    parser.add_argument("--precision", choices=["float32", "bfloat16"], default="bfloat16")
    parser.add_argument("--device", choices=["cpu", "cuda"], default="cpu")
    parser.add_argument("--profile", choices=["standard", "low"], default="standard")
    args = parser.parse_args()
    root = args.root.resolve(strict=True)
    if not args.attempt.isalnum() or root == HERE or root in HERE.parents or HERE.parents[4] in root.parents:
        raise ValueError("Use an isolated root and alphanumeric attempt name")
    if Path(sys.prefix).resolve() != (root / "venv").resolve():
        raise RuntimeError("Use the isolated interpreter")
    with exclusive():
        directory = root / "runs-v2"
        if directory.resolve().parent != root or directory.is_junction() or directory.is_symlink():
            raise ValueError("Unexpected attempt root")
        directory.mkdir(exist_ok=True)
        spent = previous_time(directory, args.group, args.device, args.task)
        if args.device == "cuda":
            if args.precision != "bfloat16":
                raise ValueError("Only BF16 is registered for CUDA comparison")
            gpu_preflight(args.profile)
            target = root / "accelerator"
            if not (target / "torch").is_dir() or target.resolve().parent != root:
                raise RuntimeError("No isolated CUDA runtime")
        elif args.profile != "standard":
            parser.error("low is a CUDA profile")
        print("verified bytes", verify(root, args.group), flush=True)
        manifest = binding(root, args.group, args.precision)
        preflight(root, psutil.virtual_memory().available)
        from contextlib import nullcontext
        guard = monitoring(root, args.profile) if args.device == "cuda" else nullcontext()
        with guard as monitor:
            out = directory / f"{args.group}-{args.device}-{args.attempt}"
            out.mkdir()
            (out / "binding.json").write_text(json.dumps(manifest), encoding="utf8")
            fault_checks(root, args.group, out)
            supervise(root, args.group, args.task, out, args.precision, args.device, args.profile,
                      monitor, spent, identity(manifest))
