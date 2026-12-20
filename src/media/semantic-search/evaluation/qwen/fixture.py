"""Deterministic synthetic clips. No user media or network access."""
import hashlib
import json
import subprocess
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

WIDTH, HEIGHT, FPS, COUNT = 512, 256, 8, 32


def frame(index, variant):
    canvas = Image.new("RGB", (WIDTH, HEIGHT), "#172537")
    ink = ImageDraw.Draw(canvas)
    # Five independent bits survive codec, patching and normalization.
    for bit in range(5):
        x = bit * 32
        ink.rectangle((x, 0, x + 31, 31), fill="white" if index & (1 << bit) else "black")
    ink.text((184, 4), f"FRAME {index:02d}     TAKE {variant:02d}",
             font=ImageFont.load_default(23), fill="white")
    ink.line((36, 186, 474, 186), fill="#768ba6", width=3)
    for x in range(36, 480, 44):
        ink.rectangle((x, 182, x + 2, 192), fill="#aabacf")
    x = 36 + round(440 * index / (COUNT - 1))
    y = 155 - variant * 3
    ink.ellipse((x - 28, y - 28, x + 28, y + 28), fill=(245, 60 + variant * 2, 42))
    ink.rectangle((0, 242, round((index + 1) * WIDTH / COUNT) - 1, 255), fill="#06bbbc")
    return canvas


def make(root):
    from budget import admit, space, MIB
    admit(root, "models")
    space(root, 8 * MIB)
    out = root / "fixture-v2"
    out.mkdir()
    entries = []
    for variant in range(20):
        path = out / f"take{variant:02d}.mp4"
        frames = b"".join(frame(i, variant).tobytes() for i in range(COUNT))
        subprocess.run([
            "ffmpeg", "-v", "error", "-n", "-f", "rawvideo", "-pixel_format", "rgb24",
            "-video_size", f"{WIDTH}x{HEIGHT}", "-framerate", str(FPS), "-i", "pipe:0",
            "-an", "-c:v", "libx264rgb", "-crf", "0", "-threads", "2", str(path),
        ], input=frames, check=True)
        decoded = subprocess.check_output([
            "ffmpeg", "-v", "error", "-i", str(path), "-pix_fmt", "rgb24",
            "-f", "rawvideo", "pipe:1",
        ])
        pts = json.loads(subprocess.check_output([
            "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_frames",
            "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", str(path),
        ]))["frames"]
        seconds = [float(i["best_effort_timestamp_time"]) for i in pts]
        if decoded != frames or seconds != [i / FPS for i in range(COUNT)]:
            raise ValueError("Lossless round trip or PTS mismatch")
        entries.append({"file": path.name, "fps": FPS, "pts": seconds,
                        "sha256": hashlib.sha256(path.read_bytes()).hexdigest()})
    (out / "undecodable.mp4").write_bytes(b"deliberately invalid video")
    (out / "frames.json").write_text(json.dumps(entries), encoding="utf8")
    print(f"Verified {len(entries)} clips x {COUNT} RGB frames and PTS at {FPS} fps")


if __name__ == "__main__":
    make(Path(sys.argv[1]).resolve(strict=True))
