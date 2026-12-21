"""Offline only. Reuse the frozen #8 and #9 evidence and #12 whole-span rules."""
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"temporal"))
from span_review import REVIEW, adjudicate, key, shared
from windows import gold, read, require


def decisions(source, base, split, spans):
    frozen = gold(source, split)
    previous = read(base/"window-review.json", REVIEW)["splits"][split]
    prior = {key(e["queryId"], e):e for e in previous}
    result = []
    for q in frozen["queries"]:
        evidence = [e for e in frozen["evidence"] if e["queryId"] == q["id"]]
        for row in spans[q["id"]]:
            refs = [e for e in evidence if shared(row,e)]
            hits = [e for e in refs if e["role"] == "hit"]
            require(hits and all(set(q["required"]) <= set(e["conditions"]) for e in hits),
                    "Missing condition evidence")
            accept, reason = adjudicate(q,row,refs,prior.get(key(q["id"],row)))
            result.append(dict(**row, queryId=q["id"], refs=[e["key"] for e in refs], reason=reason,
                               decision="verified" if accept else "excluded",
                               conditions=q["required"] if accept else []))
    return result


if __name__ == "__main__":
    print(json.dumps(decisions(Path(sys.argv[1]), Path(sys.argv[2]),sys.argv[3],
                               json.load(sys.stdin.buffer)),allow_nan=False))
