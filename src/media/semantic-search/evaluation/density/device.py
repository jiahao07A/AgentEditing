"""Bind a Windows DirectML process to the NVML card using a per-boot adapter LUID."""
import ctypes as ct
import json
import os
import re
import sys
from time import monotonic, sleep
from uuid import UUID

import win32pdh as pdh
import psutil


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def adapter(uuid):
    driver = ct.WinDLL("nvcuda.dll")
    count = ct.c_int()
    require(driver.cuInit(0) == driver.cuDeviceGetCount(ct.byref(count)) == 0, "CUDA device enumeration")
    for ordinal in range(count.value):
        device, mask = ct.c_int(), ct.c_uint()
        uid, luid = ct.create_string_buffer(16), ct.create_string_buffer(8)
        require(driver.cuDeviceGet(ct.byref(device), ordinal) == 0 and
                driver.cuDeviceGetUuid(uid, device) == 0, "CUDA device identity")
        if "GPU-" + str(UUID(bytes=uid.raw)) != uuid.lower().replace("gpu-", "GPU-"):
            continue
        require(driver.cuDeviceGetLuid(luid, ct.byref(mask), device) == 0 and mask.value == 1,
                "No single-node Windows adapter")
        return dict(uuid=uuid, luid=f"{int.from_bytes(luid.raw, 'little'):016x}")
    raise ValueError("NVIDIA card not visible through the driver")


def counters(pid, category, name):
    _, instances = pdh.EnumObjectItems(None, None, category, pdh.PERF_DETAIL_WIZARD)
    query = pdh.OpenQuery()
    try:
        selected = []
        for instance in instances:
            match = re.match(rf"pid_{pid}_luid_0x(\w{{8}})_0x(\w{{8}})_phys_\d+", instance)
            if not match:
                continue
            path = pdh.MakeCounterPath((None, category, instance, None, 0, name))
            selected.append(("".join(match.groups()).lower(), pdh.AddCounter(query, path)))
        if not selected:
            return {}
        pdh.CollectQueryData(query)
        amounts = {}
        for key, handle in selected:
            _, amount = pdh.GetFormattedCounterValue(handle, pdh.PDH_FMT_LARGE)
            amounts[key] = amounts.get(key, 0) + amount
        return {k:v for k,v in amounts.items() if v > 0}
    finally:
        pdh.CloseQuery(query)


def validate(proof, expected):
    luid = expected["luid"]
    require(proof["device"] == expected and proof["pid"] > 0, "GPU identity changed")
    for field in ("committed", "running"):
        require(set(proof[field]) == {luid} and proof[field][luid] > 0, "Unverified DirectML adapter")
    return proof


def measure(pid, expected):
    # The Windows venv launcher can sit between node and the interpreter.
    require(pid in [p.pid for p in psutil.Process().parents()[:2]], "Only attest the calling process")
    until = monotonic() + 3
    while True:
        committed = counters(pid, "GPU Process Memory", "Total Committed")
        running = counters(pid, "GPU Engine", "Running Time")
        if (committed and running) or monotonic() >= until:
            return validate(dict(pid=pid, device=expected, committed=committed, running=running), expected)
        sleep(.05)


if __name__ == "__main__":
    print(json.dumps(measure(int(sys.argv[1]), json.loads(os.environ["AE_DENSITY_DEVICE"]))))
