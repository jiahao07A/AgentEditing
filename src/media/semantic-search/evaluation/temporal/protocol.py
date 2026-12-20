"""Frozen inputs, order-aware cache keys and score-independent window merging."""
import hashlib
import json
import os
import shutil
import sqlite3
import sys
from importlib.metadata import distributions
from pathlib import Path

HERE = Path(__file__).resolve().parent
QWEN = HERE.parent / "qwen"
sys.path.insert(0, str(QWEN))
from sources import LOCK
from contract import identity
from windows import VERSION, WIDTHS, read, require, sha, windows

PLANS = {"calibration": "d2f54bb070912de76cfc0277339477866e63b76794952c80437a6a35e4cbf0e0",
         "acceptance": "cc44a662d4ac3192dc66111adb6fd62026b089b28771e744d9ada42fea0d8db5"}
STATIC, VIDEO = "static", "video"
MODES = ("video", "reverse", "repeat", "single")
QUERY = "Find the video segment that matches the user's description."
POLICY = dict(dataset=VERSION, model=LOCK["F"], reference=LOCK["reference"], dtype="bf16-l2-fp32",
              sampling="half-stride-tail-4-bin-centers-nearest-pts", pixels="512x256-letterbox-rgb",
              time="relative-list-2fps", prompt=QUERY, backend="cuda-12.8-torch-2.8.0",
              shape=[512, 256], comparison="mean-of-normalized-images", tokenTable="host-bf16")
GIB = 1024 ** 3
START = 4 * GIB
CAP = 5 * GIB
BUDGET = 1800


def code_hash(raw):
    return hashlib.sha256(raw.replace(b"\r\n", b"\n")).hexdigest()


def installed(directory, pins):
    packages = {}
    for dist in distributions(path=[str(directory)]):
        name = dist.metadata["Name"].lower().replace("_", "-")
        if name in pins:
            require(name not in packages, f"Duplicate package {name}")
            packages[name] = dist.version
    require(packages == pins, f"Runtime version drift: {sorted(set(pins.items()) ^ set(packages.items()))}")
    return packages


def runtime_binding():
    runtime = Path(sys.prefix).resolve().parent
    def pins(name):
        return dict(line.split()[0].split("==") for line in (QWEN/name).read_text().splitlines() if line)
    base = pins("requirements.txt") | pins("supervisor.txt")
    return dict(python=sys.version, base=installed(Path(sys.prefix)/"Lib/site-packages", base),
                cuda=installed(runtime/"accelerator", {"torch":"2.8.0+cu128", "torchvision":"0.23.0+cu128"}),
                monitor=installed(runtime/"monitor", pins("monitor.txt")))


def capture():
    files = [HERE / f for f in ("windows.py", "protocol.py", "measure.py", "runner.py")]
    files.extend(QWEN / f for f in ("isolation.py", "gpu_budget.py", "sources.py", "sources.json",
                                    "contract.py", "requirements.txt", "accelerator.txt", "monitor.txt"))
    files.append(QWEN / "supervisor.txt")
    return identity(dict(schema=2, policy=POLICY, runtime=runtime_binding(),
                         files={p.name: code_hash(p.read_bytes()) for p in files}))


def scoring():
    files = ["grade.mjs", "audit.py", "span_review.py", "directions.py",
             "../report.mjs", "../segments.mjs", "../coverage.mjs", "../input.mjs", "../trace.mjs"]
    hashes = "".join(code_hash((HERE/name).read_bytes()) for name in files)
    return hashlib.sha256(hashes.encode()).hexdigest()


def validate_choice(lock, selected):
    require(all(lock[k] == selected[k] for k in ("width", "cut", "floors")), "Frozen parameters changed")


def admission_lock(root):
    # Supply the separately registered digest, never derive it from the file being checked.
    digest = os.environ.get("AE_TEMPORAL_LOCK")
    require(digest and len(digest) == 64, "Missing registered lock digest")
    folder = root / "calibration-report"
    lock = read(folder / "lock.json", digest)
    result = read(folder / "calibration-result.json", lock["calibration"])
    require(lock["version"] == result["version"] == VERSION
            and lock["capture"] == result["capture"] == capture()
            and lock["scoring"] == result["scoring"] == scoring()
            and lock["plan"] == sha(root / "plans.json")
            and read(root / "plans.json") == PLANS, "Calibration binding changed")
    validate_choice(lock, result["choices"][0])
    validate_choice(lock, result)
    return lock


def check_order(split, history, phase):
    order = (["cancel"] if split == "calibration" else []) + ["index", "query", "diagnostic"]
    require(history + [phase] == order[:len(history)+1], "Out-of-order or repeated phase")


def check_disk(free, used, extra):
    if free < 20*GIB + extra or used + extra > 4*GIB:
        raise OSError("Insufficient disk budget after projected writes")


def space(root, extra_mib, fresh=False):
    # Reserve an additional 8 MiB for a terminal failure record and monitor samples.
    used = 0 if fresh else sum(p.stat().st_size for p in root.rglob("*") if p.is_file())
    check_disk(shutil.disk_usage(root).free, used, (extra_mib + 8)*1024**2)


def plan(root, split):
    data = read(root / (split + ".json"), PLANS[split])
    require(data["version"] == VERSION and data["split"] == split, "Incorrect plan")
    return data


def order(row, mode):
    ids = row["frames"]
    if mode == "repeat":
        return ids[:1] * 4
    if mode == "reverse":
        return ids[::-1]
    if mode == "single":
        return ids[:1]
    require(mode in (STATIC, VIDEO), "Unknown representation")
    return ids.copy()


def cache_key(row, mode, signature):
    return identity(dict(row=row, mode=mode, order=order(row, mode), contract=signature))


class Cache:
    def __init__(self, path, signature):
        self.signature = signature
        self.db = sqlite3.connect(path)
        self.db.execute("CREATE TABLE IF NOT EXISTS vectors (id TEXT PRIMARY KEY, vector BLOB, digest TEXT)")

    def load(self, row, mode):
        key = cache_key(row, mode, self.signature)
        record = self.db.execute("SELECT vector, digest FROM vectors WHERE id=?", (key,)).fetchone()
        if record is None:
            return None
        value, digest = record
        require(len(value) == 8192 and hashlib.sha256(value).hexdigest() == digest, "Corrupt vector")
        return value

    def commit(self, rows):
        with self.db:
            for row, mode, value in rows:
                require(len(value) == 8192, "Wrong dimension")
                key = cache_key(row, mode, self.signature)
                self.db.execute("INSERT INTO vectors VALUES (?,?,?)",
                                (key, value, hashlib.sha256(value).hexdigest()))

    def close(self):
        self.db.close()


def window_set(data, width):
    return [row for a in data["assets"] for row in windows(a, width)]


def rank(rows, scores, threshold):
    # All rows have already been scored, so a low-scoring early frame cannot suppress a better one.
    raw = sorted(range(len(rows)), key=lambda i: (-scores[i], i))
    scenes, kept, parents = {}, [], {}
    for i in raw:
        row = rows[i]
        group = scenes.setdefault((row["assetId"], row["sourceRevision"], row["scene"]), [])
        for j in group:
            other = rows[j]
            overlap = min(row["endMs"], other["endMs"]) - max(row["startMs"], other["startMs"])
            span = max(row["endMs"], other["endMs"]) - min(row["startMs"], other["startMs"])
            if overlap >= threshold * span:
                parents[i] = j
                break
        else:
            kept.append(i)
            group.append(i)
    return dict(raw=raw, kept=kept, parents=parents)


def budget(free):
    from gpu_budget import RESERVE
    require(free >= START, "Insufficient free VRAM before startup")
    return min(CAP, free - RESERVE)
