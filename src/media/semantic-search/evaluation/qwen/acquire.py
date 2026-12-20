"""Reproduce the pinned offline cache. Network transfer requires --download."""
import argparse
from pathlib import Path
import subprocess

from sources import LOCK, verify, verify_file
from budget import admit


def acquire(path, url, digest, size):
    if path.exists():
        verify_file(path, digest, size)
        return
    part = path.with_name(path.name + ".part")
    if not part.exists() or size is None or part.stat().st_size != size:
        if part.is_symlink():
            raise ValueError("Refusing a symlinked partial download")
        subprocess.run(["curl.exe", "--fail", "--show-error", "--silent", "--location",
                        "--proto", "=https", "--proto-redir", "=https", "--retry", "3",
                        "--continue-at", "-", "--output", str(part), url], check=True)
    verify_file(part, digest, size)
    part.rename(path)


def prepare(root):
    admit(root, "models")
    ref = root / "ref"
    for target in (ref, root / "F", root / "E"):
        if target.resolve().parent != root or target.is_symlink() or target.is_junction():
            raise ValueError("Refusing a redirected download target")
        target.mkdir(exist_ok=True)
    base = f'https://raw.githubusercontent.com/QwenLM/Qwen3-VL-Embedding/{LOCK["reference"]}'
    for name, digest in LOCK["source"].items():
        prefix = "" if name == "LICENSE" else "src/models/"
        acquire(ref / name, f"{base}/{prefix}{name}", digest, None)
    for group in ("F", "E"):
        model = LOCK[group]
        base = f'https://huggingface.co/{model["id"]}/resolve/{model["revision"]}'
        for name, (size, digest) in model["files"].items():
            if size >= 100_000_000 and not (root / group / name).exists():
                admit(root, "models")
            acquire(root / group / name, f"{base}/{name}", digest, size)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("--download", action="store_true")
    args = parser.parse_args()
    root = args.root.resolve(strict=True)
    repo = Path(__file__).resolve().parents[5]
    if root == repo or repo in root.parents or not (root / "venv" / "pyvenv.cfg").is_file():
        raise ValueError("Expected an isolated experiment directory outside the repository")
    if args.download:
        prepare(root)
    for group in ("F", "E"):
        print(group, "verified bytes", verify(root, group))
