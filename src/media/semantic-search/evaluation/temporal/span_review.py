"""Score-independent span evidence. This module never enters the retrieval worker."""
import sys
from pathlib import Path

from protocol import WIDTHS, admission_lock, plan, space, window_set
from windows import gold, read, require, sample, save, sha

REVIEW = "36f9499e22c6019871be8caf71815b1af434537f9921e972ecf66125f23db75e"
# These #8 rubrics describe a transition, or an exclusion that must hold for the whole span.
EVENTS = {"O01", "O05", "M20", "A10", "O12"}
EXCLUSIONS = {"M07", "M15", "M20"}


def shared(a, b):
    if a["assetId"] != b["assetId"] or a["sourceRevision"] != b["sourceRevision"]:
        return 0
    return max(0, min(a["endMs"], b["endMs"]) - max(a["startMs"], b["startMs"]))


def key(q, r):
    return q, r["assetId"], r["sourceRevision"], r["startMs"], r["endMs"]


def adjudicate(query, row, refs, previous):
    same = [e for e in refs if key(query["id"], row) == key(e["queryId"], e)]
    if same:
        return same[0]["role"] == "hit", "exact-8"
    if previous:
        return previous["decision"] == "verified", "exact-9"
    hits = [e for e in refs if e["role"] == "hit"]
    if any(e["role"] != "hit" for e in refs):
        return False, "conflicting-evidence"
    exclusion = query["id"] in EXCLUSIONS
    event = query["category"] == "direction" or query["id"] in EVENTS
    if exclusion and not any(shared(row, e) == row["endMs"] - row["startMs"] for e in hits):
        return False, "missing-whole-window-evidence"
    if event:
        return (any(shared(row, e) == e["endMs"] - e["startMs"] for e in hits),
                "full-transition-with-exclusion" if exclusion else "full-transition")
    if exclusion:
        return True, "negative-throughout"
    # For simultaneously observed states, demand evidence over at least half of this exact cut.
    return any(2 * shared(row, e) >= row["endMs"] - row["startMs"] for e in hits), "continuous-state"


def prepare(source, baseline, root, side, verify=False):
    data, frozen = plan(root, side), gold(source, side)
    prior = read(baseline / "window-review.json", REVIEW)["splits"][side]
    lookup = {key(e["queryId"], e): e for e in prior}
    widths = WIDTHS if side == "calibration" else [admission_lock(root)["width"]]
    if not verify:
        space(root, 8)
    assets = {a["id"]: a for a in data["assets"]}
    spans, review = {}, {}
    for q in frozen["queries"]:
        if q["category"] != "direction":
            continue
        for label in q["labels"]:
            asset = assets[label["assetId"]]
            left, right = label["startMs"], label["endMs"]
            require(0 <= left < right <= asset["durationMs"], "Label exceeds source")
            require(not any(left < c < right for c in asset["cuts"]), "Diagnostic crosses a cut")
            frames = sample(asset["pts"], left, right)
            spans[key("", label)] = dict(**label, frames=frames, pts=[asset["pts"][i] for i in frames],
                                        scene=sum(c <= left for c in asset["cuts"]), widthMs=0)
    for width in widths:
        for row in window_set(data, width):
            for q in frozen["queries"]:
                k = key(q["id"], row)
                if k in review or not any(shared(row, label) for label in q["labels"]):
                    continue
                refs = [e for e in frozen["evidence"] if e["queryId"] == q["id"] and shared(row, e)]
                require(any(e["role"] == "hit" for e in refs), "Missing #8 evidence")
                for e in refs:
                    if e["role"] == "hit":
                        require(set(q["required"]) <= set(e["conditions"]), "Incomplete reference")
                decision, reason = adjudicate(q, row, refs, lookup.get(k))
                review[k] = dict(queryId=q["id"], assetId=k[1], sourceRevision=k[2], startMs=k[3],
                                 endMs=k[4], refs=[e["key"] for e in refs], reason=reason,
                                 decision="verified" if decision else "excluded",
                                 conditions=q["required"] if decision else [])
    for kind, rows in (("spans", spans), ("review", review)):
        path = root / f"{side}-{kind}.json"
        if verify:
            require(read(path) == list(rows.values()), "Evidence changed since preparation")
        else:
            save(path, list(rows.values()))
    print(side, "diagnostics", len(spans), "adjudications", len(review),
          "sha", sha(root / (side + "-review.json")))


if __name__ == "__main__":
    require(sys.argv[5:] in ([], ["--verify"]), "Unexpected option")
    prepare(*(Path(v) for v in sys.argv[1:4]), sys.argv[4], bool(sys.argv[5:]))
