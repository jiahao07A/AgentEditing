"""Pinned experiment identity. No imports from the model runtime."""
import hashlib
import json
import sys
from importlib.metadata import version
from pathlib import Path

HERE = Path(__file__).resolve().parent
QUERY = "A red ball moves from left to right."
FILES = ("fixture.py", "contract.py", "worker.py", "gpu_budget.py", "isolation.py", "run.py",
         "budget.py", "sources.py", "sources.json", "requirements.txt", "supervisor.txt",
         "accelerator.txt", "monitor.txt")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def identity(manifest):
    return digest(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode())


def fixtures(root):
    folder = root / "fixture-v2"
    if folder.resolve().parent != root or folder.is_junction() or folder.is_symlink():
        raise ValueError("Unexpected fixture directory")
    clips = json.loads((folder / "frames.json").read_text(encoding="utf8"))
    if len(clips) != 20:
        raise ValueError("Expected 20 clips")
    for i, clip in enumerate(clips):
        path = folder / f"take{i:02d}.mp4"
        expected = dict(file=path.name, fps=8, pts=[j / 8 for j in range(32)],
                        sha256=digest(path.read_bytes()))
        if path.is_symlink() or expected != clip:
            raise ValueError("Fixture identity mismatch")
    if (folder / "undecodable.mp4").read_bytes() != b"deliberately invalid video":
        raise ValueError("Bad-input fixture changed")
    return clips


def binding(root, group, precision):
    from sources import LOCK
    packages = {}
    for line in (HERE / "requirements.txt").read_text(encoding="utf8").splitlines():
        name, pinned = line.split("==")
        packages[name] = version(name)
        if packages[name] != pinned:
            raise ValueError(f"Unexpected version of {name}")
    return dict(schema=2, group=group, precision=precision, query=digest(QUERY.encode()),
                model=LOCK[group], reference=LOCK["reference"], clips=fixtures(root),
                files={name: digest((HERE / name).read_bytes()) for name in FILES},
                python=sys.version, packages=packages, threads=8)


def validate_binding(manifest, status):
    if (manifest["schema"] != 2 or manifest["group"] != status["group"]
            or manifest["precision"] != status["precision"]
            or identity(manifest) != status["contract"]):
        raise ValueError("Invalid measurement contract")
