"""Direction tests are restricted to a separate reference-only cache after ranking."""
from collections import Counter
from itertools import product
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import numpy as np
from audit import audit_phase, diagnostic, replay, wire
from span_review import key, prepare
from protocol import MODES, cache_key, capture, order, plan, scoring, space
from windows import gold, read, require, save, sha

TIE = 1e-5


def verdict(delta):
    return "tie" if abs(delta) <= TIE else ("win" if delta > 0 else "loss")


def calculate(source, root, side):
    data = plan(root, side)
    primary = audit_phase(root, side, "query")["observations"]
    vectors = diagnostic(root, side)
    sig = capture()
    spans = {key("", row):row for row in read(root / f"{side}-spans.json")}
    references = gold(source, side)
    queries, pairs = {}, {}
    for i, query in enumerate(references["queries"]):
        if query["category"] != "direction":
            continue
        require(primary[i]["trial"] == 0 and primary[i]["index"] == i, "Diagnostic query drift")
        record = read(root / (side + "-run-query") / f"q{i}-0.json", primary[i]["sha"])
        require(data["queries"][i]["id"] == record["id"] == query["id"], "Query order drift")
        queries[query["id"]] = np.asarray(record["vector"])
        pairs.setdefault(query["pairId"], []).append(query)
    require(len(pairs) == 6, "Expected six real pairs")
    rows, comparisons = [], []
    for pair, items in pairs.items():
        for correct, wrong in (items, items[::-1]):
            q, opponent = correct["id"], wrong["id"]
            for label in correct["labels"]:
                span = spans[key("", label)]
                scores = {}
                for mode in MODES:
                    vec = vectors[cache_key(span, mode, sig)]
                    target, reverse = float(queries[q] @ vec), float(queries[opponent] @ vec)
                    scores[mode] = dict(target=target, opponent=reverse, delta=target-reverse,
                                        result=verdict(target-reverse), order=order(span, mode))
                rows.append(dict(pair=pair, query=q, other=opponent, span=span, scores=scores,
                                 flip=scores["video"]["result"] == "win" and
                                 scores["reverse"]["result"] == "loss"))
            # Both positive directions must be real, on the same source. Exclude unmatched references.
            for pos, neg in product(correct["labels"], wrong["labels"]):
                if pos["sourceRevision"] != neg["sourceRevision"]:
                    continue
                a, b = spans[key("", pos)], spans[key("", neg)]
                by_mode = {}
                for mode in MODES:
                    forward = float(queries[q] @ vectors[cache_key(a, mode, sig)])
                    backward = float(queries[q] @ vectors[cache_key(b, mode, sig)])
                    by_mode[mode] = dict(target=forward, opposite=backward, delta=forward-backward,
                                         result=verdict(forward-backward))
                comparisons.append(dict(pair=pair, query=q, positive=pos, negative=neg, scores=by_mode))
    def totals(records):
        return {mode:dict(Counter(r["scores"][mode]["result"] for r in records)) for mode in MODES}
    require(len({r["query"] for r in comparisons}) == 12, "Unpaired real query")
    summary = dict(labels=len(rows), sameSource=len(comparisons), byText=totals(rows),
                   byClip=totals(comparisons), correctFlips=sum(r["flip"] for r in rows),
                   strictPairs=sum(all(r["scores"]["video"]["result"] == "win"
                                       for r in comparisons if r["pair"] == p) for p in pairs))
    return dict(side=side, capture=sig, summary=summary, references=rows, comparisons=comparisons,
                spans=sha(root / f"{side}-spans.json"))


def verify_outputs(source, baseline, root, side):
    prepare(source, baseline, root, side, verify=True)
    ranks = replay(root, side)
    require(wire(ranks) == (root/f"{side}-ranks.json").read_bytes(), "Ranking or timing drift")
    expected = calculate(source, root, side)
    require(wire(expected) == (root/f"{side}-directions.json").read_bytes(), "Direction score drift")
    return dict(capture=capture(), scoring=scoring(),
                **{kind:sha(root/f"{side}-{kind}.json") for kind in ("directions","ranks","review")})


if __name__ == "__main__":
    source, root, side = Path(sys.argv[1]), Path(sys.argv[2]).resolve(), sys.argv[3]
    if len(sys.argv) == 5:
        import json
        space(root, 256)
        print(json.dumps(verify_outputs(source, Path(sys.argv[4]), root, side)))
    else:
        space(root, 8)
        result = calculate(source, root, side)
        save(root / f"{side}-directions.json", result)
        print(side, result["summary"])
