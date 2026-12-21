"""Run the existing DirectML worker under the #10 Windows job and whole-card monitor."""
import json
import math
import os
from pathlib import Path
import shutil
import sys
from time import perf_counter, sleep

import psutil
import win32job

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent / "temporal")]
from device import adapter, validate
from protocol import BUDGET, GIB, START, space
from gpu_budget import MAX_GAP, RESERVE, Sampler, monitoring
from isolation import ProbeJob, exclusive
from windows import VERSION, read, save, sha, require


def setup(base, runtime, root):
    require(base.parent == runtime.parent == root.parent and root not in (runtime, base)
            and not root.is_relative_to(HERE.parents[4]), "Separate evaluation directory required")
    require(Path(sys.prefix).resolve() == (runtime / "venv").resolve(), "Unexpected environment")
    read(base / "environment.json", "95712c46a7f2ea9182a0c4182e8ba9cf963704d2c02f92407b0c094715c3f91e")
    if not root.exists():
        space(root.parent, 256, fresh=True)
        root.mkdir()
        save(root / "session.json", dict(version=VERSION, root=str(root)))
    require(read(root / "session.json") == dict(version=VERSION, root=str(root)), "Unexpected run")
    os.environ.update(AE_DENSITY_ROOT=str(root), TMP=str(root), TEMP=str(root),
                      HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1")


def output_file(root, split, phase):
    if phase.startswith("index-"):
        return root/f"{split}-{phase[6:]}/index.json"
    return root/f"{split}-{phase}"/("probe.json" if phase == "probe" else "responses.json")


def check_state(state, samples, spent):
    require(all(type(state[k]) is int for k in ("exit","initial","minHost","peak","minFree","samples"))
            and all(type(state[k]) in (int,float) and math.isfinite(state[k])
                    for k in ("elapsed","spent","releaseSeconds","maxGap")), "Invalid history numbers")
    require(state["status"] == "complete" and state["exit"] == 0 and state["released"] is True
            and state["spent"] == spent and 0 < state["elapsed"] <= BUDGET-spent
            and 0 <= state["releaseSeconds"] <= min(10, state["elapsed"]), "Invalid stage lifecycle")
    require(state["initial"] >= START and state["minHost"] >= 4*GIB and 0 < state["peak"] <= 11*GIB
            and len(samples) == state["samples"] > 0, "Invalid resource record")
    times = [0, *[t for t,_ in samples],state["elapsed"]]
    gaps = [y-x for x,y in zip(times,times[1:])]
    require(all(0 <= gap <= MAX_GAP for gap in gaps) and max(gaps) == state["maxGap"]
            and all(type(v) is int and v >= RESERVE for _,v in samples)
            and state["minFree"] == min([state["initial"], *[x for _,x in samples]]), "Unsafe history")


def previous(root, split, phase, spent, lock, device):
    folder = root/f"{split}-{phase}"
    state = read(folder/"status.json")
    start = read(folder/"start.json")
    expected = dict(split=split, phase=phase, spent=spent, lock=lock, device=device)
    require(all(state[k] == start[k] == v for k,v in expected.items()), "Prior identity changed")
    require(state["initial"] == start["initial"] and start["initial"] >= START, "Prior startup drift")
    check_state(state, read(folder/"monitor.json", state["monitor"]), spent)
    data = read(output_file(root,split,phase), state["output"])
    if phase == "probe":
        validate(data,device)
    elif phase.startswith("index-"):
        validate(data["adapter"],device)
        require(sha(root/f"{split}-{phase[6:]}/vectors.json") == data["vectorHash"], "Changed vectors")
    return spent + state["elapsed"]


def stop_orphans(job):
    # Use membership, not a check of the launcher's lifetime, to avoid an exit race.
    info = win32job.QueryInformationJobObject(job.handle, win32job.JobObjectBasicAccountingInformation)
    if info["ActiveProcesses"]:
        win32job.TerminateJobObject(job.handle, 1)


def finish(job, sensor):
    # Sample throughout job shutdown, even after the node launcher has exited.
    begin = perf_counter()
    try:
        try:
            stop_orphans(job)
        finally:
            released = job.close()
    finally:
        duration = perf_counter()-begin
        failure = sensor.finish()
    return released, duration, failure, perf_counter()


def admit(root, split, phase, device):
    require(split in ("calibration", "acceptance"), "Split")
    lock = None
    presets = ["balanced", "fine"]
    if split == "acceptance":
        lock = os.environ["AE_DENSITY_LOCK"]
        selected = read(root/"calibration-report/lock.json", lock)
        require(selected["version"] == VERSION and selected["choice"]["preset"] in presets, "Lock")
        presets = [selected["choice"]["preset"]]
    required = ["probe"] + ["index-"+p for p in presets] + ["queries"]
    require(phase in required, "Stage")
    spent = 0
    for name in required[:required.index(phase)]:
        spent = previous(root,split,name,spent,lock,device)
    require(spent < BUDGET and psutil.virtual_memory().available >= 12*GIB, "Time/RAM preflight")
    space(root, 512)
    return spent, lock


def execute(base, runtime, root, split, phase):
    setup(base, runtime, root)
    device = adapter(card())
    spent, lock = admit(root, split, phase, device)
    os.environ.update(AE_DENSITY_DEVICE=json.dumps(device), AE_DENSITY_PYTHON=sys.executable)
    build = phase.startswith("index-")
    script = HERE.parent/"build-index.mjs" if build else HERE/"observe.mjs"
    if phase == "probe":
        script = HERE/"probe.mjs"
    args = [shutil.which("node"), "--import", "tsx", str(script), str(base), split]
    if build:
        args += ["B", "run3", phase.removeprefix("index-")]
    with monitoring(runtime, "low", expected_uuid=device["uuid"]) as (reader, initial, _):
        require(initial >= START, "Below 4 GiB launch threshold")
        out = root/f"{split}-{phase}"
        out.mkdir()
        record = dict(split=split, phase=phase, spent=spent, lock=lock, status="error", initial=initial, device=device,
                      minHost=psutil.virtual_memory().available, peak=0)
        save(out/"start.json", record)
        with (out/"log.txt").open("xb") as stdout, (out/"error.txt").open("xb") as stderr:
            start = perf_counter()
            sensor = Sampler(reader, start)
            sensor.thread.start()
            try:
                job = ProbeJob(args, stdout, stderr)
            except BaseException:
                sensor.finish()
                raise
            next_disk = start
            try:
                while job.child.poll() is None:
                    now = perf_counter()
                    error = sensor.check()
                    if error:
                        record["status"] = error
                        break
                    try:
                        tree = [job.process, *job.process.children(recursive=True)]
                        record["peak"] = max(record["peak"], sum(p.memory_info().rss for p in tree))
                    except psutil.NoSuchProcess:
                        pass
                    record["minHost"] = min(record["minHost"], psutil.virtual_memory().available)
                    if record["minHost"] < 4*GIB or record["peak"] > 11*GIB:
                        record["status"] = "memory"
                        break
                    if now-start+spent >= BUDGET or (phase == "probe" and now-start>=120):
                        record["status"] = "timeout"
                        break
                    if now >= next_disk:
                        space(root, 64)
                        next_disk = now + .5
                    sleep(.04)
                else:
                    record["status"] = "complete" if job.child.returncode == 0 else "error"
            finally:
                released, release_seconds, failure, end = finish(job,sensor)
                record.update(elapsed=end-start, released=released, releaseSeconds=release_seconds,
                              exit=job.child.returncode)
                save(out/"monitor.json", sensor.samples)
                times = [0, *[t for t,_ in sensor.samples],end-start]
                record.update(maxGap=max(y-x for x,y in zip(times,times[1:])),
                              minFree=min([initial,*[x for _,x in sensor.samples]]),
                              samples=len(sensor.samples), monitor=sha(out/"monitor.json"))
                if failure or not released or record["releaseSeconds"] > 10 or record["minFree"] < RESERVE or (
                        not sensor.samples or record["maxGap"] > MAX_GAP or spent+end-start > BUDGET):
                    record["status"] = failure or "protection"
                if record["status"] == "complete":
                    check_state(record, sensor.samples, spent)
                    result = output_file(root,split,phase)
                    record["output"] = sha(result)
                save(out/"status.json",record)
                print(json.dumps({k:v for k,v in record.items() if k!="device"}),flush=True)
        require(record["status"] == "complete", "Stopped, preserve all records")


def card():
    import subprocess
    uuid = subprocess.check_output(["nvidia-smi","--id=0","--query-gpu=uuid","--format=csv,noheader"],
                                   text=True, timeout=10).strip()
    require(uuid.startswith("GPU-") and "\n" not in uuid, "Unexpected GPU")
    return uuid


if __name__ == "__main__":
    with exclusive():
        execute(*(Path(x).resolve() for x in sys.argv[1:4]),*sys.argv[4:])
