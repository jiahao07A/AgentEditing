"""Read-only, independent check against the frozen #9 scene lists, not the returned scene IDs."""
from bisect import bisect_right
import math
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"temporal"))
from windows import INDEX, read, require


def check(span, assets, actual, cuts, seconds):
    name = span["assetId"]
    a = assets[name]
    require(span["sourceRevision"] == a["sourceRevision"], "Source drift")
    if seconds:
        left, right = [math.floor(span[k]*1000+.5) for k in ("start","end")]
        sample = actual[name,span["sampleTime"]]
    else:
        left, right, sample = [span[k] for k in ("startMs","endMs","sampleMs")]
        require((name,sample) in actual, "Unobserved point")
    require(0 <= left <= sample < right <= a["durationMs"], "Frame or window exceeds source")
    require(bisect_right(cuts[name],left) == bisect_right(cuts[name],right-1), "Cross-cut window")


def verify(base, root, split, expected):
    folder = root/f"{split}-report"
    summary = read(folder/"summary.json",expected)
    b = read(base/f"run3/{split}-B/index.json",INDEX[split])
    project = read(base/f"{split}-project.json",b["projectHash"])
    assets = {a["id"]:a for a in project["assets"]}
    cuts = {x["id"]:[round(1000*c) for c in x["cuts"]] for x in b["shots"]}
    raw = merged = 0
    for option in summary["results"]:
        preset = option["preset"]
        receipt = read(root/f"{split}-index-{preset}/status.json")
        index = read(root/f"{split}-{preset}/index.json",receipt["output"])
        records = read(root/f"{split}-{preset}/vectors.json",index["vectorHash"])
        actual = {(r["assetId"],r["sampleTime"]):r["observedMs"] for r in records}
        kept = {(r["assetId"],r["observedMs"]) for r in records}
        label = f"{split}-{preset}-{option['policy']}"
        payload = read(folder/f"{label}-protocol.json",option["hashes"]["protocol"])
        orders = read(folder/f"{label}-orders.json",option["hashes"]["orders"])
        require(len(orders)==len(payload["queries"])==40, "Incomplete orders")
        for q, order in zip(payload["queries"],orders,strict=True):
            require(q["id"]==order["id"], "Question mismatch")
            candidates = q["runs"]["B"]["candidates"]
            require(len(candidates)==len(records), "Raw candidate truncation")
            for c in candidates:
                check(c,assets,kept,cuts,False)
                raw += 1
            for h in order["merged"]+order["unfiltered"]:
                check(h,assets,actual,cuts,True)
                merged += 1
    print(split, "cuts",sum(map(len,cuts.values())), "raw",raw,"post-merge",merged,"violations",0)


if __name__ == "__main__":
    verify(Path(sys.argv[1]),Path(sys.argv[2]),sys.argv[3],sys.argv[4])
