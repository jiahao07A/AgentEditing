"""Window and timestamp preparation for the fixed #8 corpus. Never import model code here."""
import hashlib
import json
from bisect import bisect_left
from pathlib import Path

VERSION = "8016a0dd9afd61022df61a65d88ccd686dfbd8590f8fefa514339a25f6674cd7"
SPLITS = ("calibration", "acceptance")
INDEX = dict(calibration="376bea3824675bc6c0c27c9123651e1e6d1424ec0f296d79af4ba11298dccdbf",
             acceptance="e885c1bfeb2721d03aa6881b409bbee5a07ce57f93a37ef6667eab941719a773")
WIDTHS = (2000, 4000, 8000)


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read(path, expected=None):
    data = path.read_bytes()
    if expected is not None:
        require(hashlib.sha256(data).hexdigest() == expected, f"Changed {path.name}")
    return json.loads(data)


def save(file, obj):
    temp = file.with_name(file.name + ".partial")
    with temp.open("x", encoding="utf8") as stream:
        json.dump(obj, stream, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    require(not file.exists(), "Refuse to replace an observation")
    temp.rename(file)


def ranges(cuts, length, width):
    require(width in WIDTHS and length > 0 and cuts == sorted(set(cuts)), "Invalid cut list")
    bounds = [0, *cuts, length]
    for scene, (start, end) in enumerate(zip(bounds, bounds[1:])):
        require(0 <= start < end <= length, "Invalid scene")
        while True:
            stop = min(start + width, end)
            yield scene, start, stop
            if stop == end:
                break
            start += width // 2


def sample(pts, start, end):
    left, right = bisect_left(pts, start), bisect_left(pts, end)
    require(right > left, "No displayed frame inside window")
    frames = []
    for i in range(4):
        center = start + (end - start) * (2 * i + 1) / 8
        j = bisect_left(pts, center, left, right)
        candidates = (k for k in [j - 1, j] if left <= k < right)
        frames.append(min(candidates, key=lambda k: (abs(pts[k] - center), k)))
    return frames


def windows(asset, width):
    pts = asset["pts"]
    for scene, start, end in ranges(asset["cuts"], asset["durationMs"], width):
        frames = sample(pts, start, end)
        yield dict(assetId=asset["id"], sourceRevision=asset["sourceRevision"], scene=scene,
                   widthMs=width, startMs=start, endMs=end, frames=frames,
                   pts=[pts[i] for i in frames], sampleMs=pts[frames[1]])


def decode(path):
    import av
    with av.open(str(path)) as media:
        stream = media.streams.video[0]
        stream.codec_context.thread_count = 2
        for frame in media.decode(stream):
            require(frame.pts is not None and frame.time_base, "Missing decoded timestamp")
            yield frame, round(frame.pts * frame.time_base * 1000)


def gold(source, side):
    require(side in SPLITS, "split")
    name = side + ".private.json"
    manifest = read(source / "rc01/manifest.json", VERSION)
    return read(source / "rc01" / name, manifest["files"][name])


def prepare(source, baseline, output):
    from protocol import space
    require(not output.exists() and output.resolve().parent == baseline.resolve().parent,
            "Use a fresh sibling in the isolated evaluation area")
    space(output.parent, 4, fresh=True)
    output.mkdir()
    manifest = read(source / "rc01/manifest.json", VERSION)
    refs = read(source / "rc01/sources.json", manifest["files"]["sources.json"])
    timing = read(source.parent / "timing.private.json", refs["../timing.private.json"])
    clocks = {item["assetId"]: item for item in timing}
    seen = set()
    hashes = {}
    for side in SPLITS:
        data = gold(source, side)
        index = read(baseline / "run3" / (side + "-B") / "index.json", INDEX[side])
        other = read(baseline / "run3" / (side + "-D") / "index.json")
        require(data["split"] == side == index["split"] and index["version"] == VERSION, "Dataset")
        assets = []
        variable = cuts_count = 0
        for a, shot, check in zip(data["assets"], index["shots"], other["shots"], strict=True):
            name = a["assetId"]
            path = source.parent / "media" / (name + ".mp4")
            t = clocks[name]
            require(name == shot["id"] == check["id"] and shot["cuts"] == check["cuts"], "Scene drift")
            require(a["sourceRevision"] == sha(path) == t["sourceRevision"] == shot["sourceRevision"]
                    == check["sourceRevision"] and a["sourceRevision"] not in seen, "Source revision")
            seen.add(a["sourceRevision"])
            pts = [ms for _, ms in decode(path)]
            require(len(pts) == a["frames"] == len(t["pts"]) and pts == sorted(set(pts)), "Frame count")
            require(all(abs(x-y) <= 1 for x, y in zip(pts, t["pts"], strict=True)), "PTS drift")
            gaps = [j-i for i, j in zip(pts, pts[1:])]
            variable += int(max(gaps) - min(gaps) > 1)
            cuts = [round(c*1000) for c in shot["cuts"]]
            cuts_count += len(cuts)
            assets.append(dict(id=name, sourceRevision=a["sourceRevision"], durationMs=a["durationMs"],
                               sourceFps=a["fps"], pts=pts, cuts=cuts))
        require(len(assets) == 60 and len(data["queries"]) == 40, "Frozen set incomplete")
        counts = {size: sum(1 for a in assets for _ in windows(a, size)) for size in WIDTHS}
        plan = dict(split=side, version=VERSION, assets=assets, counts=counts,
                    queries=[dict(id=q["id"], text=q["text"]) for q in data["queries"]])
        path = output / (side + ".json")
        save(path, plan)
        hashes[side] = sha(path)
        print(side, "verified", len(assets), "assets", sum(len(a["pts"]) for a in assets),
              "frames", cuts_count, "cuts", variable, "variable", counts, flush=True)
    save(output / "plans.json", hashes)


if __name__ == "__main__":
    import sys
    prepare(*(Path(v).resolve() for v in sys.argv[1:]))
