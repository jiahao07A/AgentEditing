"""Validate the exact local reference and model snapshots without contacting the Hub."""
import hashlib
import json
from pathlib import Path

LOCK = json.loads(Path(__file__).with_name("sources.json").read_text(encoding="utf8"))


def verify_file(path, expected, size=None):
    if not path.is_file() or path.is_symlink():
        raise FileNotFoundError(path.name)
    actual = path.stat().st_size
    if size is not None and size != actual:
        raise ValueError(f"Size mismatch: {path.name}")
    with path.open("rb") as src:
        if len(expected) == 40:
            digest = hashlib.sha1(f"blob {actual}\0".encode())
            for block in iter(lambda: src.read(1 << 20), b""):
                digest.update(block)
        else:
            digest = hashlib.file_digest(src, "sha256")
    if digest.hexdigest() != expected:
        raise ValueError(f"Digest mismatch: {path.name}")
    return actual


def verify(root, group):
    for folder in (root / "ref", root / group):
        if folder.is_symlink() or folder.is_junction() or folder.resolve().parent != root:
            raise ValueError("Unexpected reference or model directory")
    if {x.name for x in (root / "ref").iterdir()} != set(LOCK["source"]):
        raise ValueError("Unexpected reference contents")
    for filename, digest in LOCK["source"].items():
        verify_file(root / "ref" / filename, digest)
    model = root / group
    files = LOCK[group]["files"]
    total = sum(verify_file(model / name, digest, size) for name, (size, digest) in files.items())
    if {x.name for x in model.iterdir()} != set(files):
        raise ValueError("Unexpected model contents")
    return total
