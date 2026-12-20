"""Disk admission before downloads and common attempt limits. Uses only the standard library."""
import argparse
import json
from pathlib import Path
import shutil

GIB = 1024 ** 3
MIB = 1024 ** 2
DISK_LIMIT = 20 * GIB
COLD, SINGLE, BATCH, TOTAL = 120, 15, 120, 1200
HERE = Path(__file__).resolve().parent


def space(root, extra=0):
    sizes = {}
    for path in root.rglob("*"):
        if path.is_file():
            stat = path.stat()
            sizes[stat.st_dev, stat.st_ino] = stat.st_size
    if sum(sizes.values()) + extra > DISK_LIMIT:
        raise OSError("Experiment disk budget")
    if shutil.disk_usage(root).free < DISK_LIMIT + extra:
        raise OSError("Insufficient free space after projected writes")


def missing_bytes(root, files):
    total = 0
    for path, size in files:
        if not path.exists():
            part = path.with_name(path.name + ".part")
            present = part.stat().st_size if part.is_file() else 0
            total += max(0, size - present)
    return total


def admit(root, step):
    if root == HERE or root in HERE.parents or HERE.parents[4] in root.parents:
        raise ValueError("Use an isolated directory")
    # Conservative peak, including download + unpack. All scratch paths stay on this volume.
    if step == "cpu":
        extra = 4 * GIB
    elif step == "cuda":
        extra = 3_468_924_690 + 7_407_445_516 + 128 * MIB
    else:
        lock = json.loads((HERE / "sources.json").read_text(encoding="utf8"))
        files = [(root / group / name, size) for group in ("F", "E")
                 for name, (size, _) in lock[group]["files"].items()]
        extra = missing_bytes(root, files) + 2 * MIB
    space(root, extra)
    return extra


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("step", choices=["cpu", "models", "cuda"])
    args = parser.parse_args()
    print("Reserved headroom (bytes)", admit(args.root.resolve(strict=True), args.step))
