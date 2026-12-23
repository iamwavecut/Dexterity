"""Compare results of bench/profile-test.html: the first is the reference.

The last line of each file is a sign test: on how many inputs it is closer to the reference than the
file before it.

Usage: python tools/profile_compare.py REFERENCE.json OTHER.json [...]
"""

import json
import math
import sys
from pathlib import Path


def quantile(values: list[float], q: float) -> float:
    return sorted(values)[min(len(values) - 1, int(q * len(values)))]


def main() -> None:
    reference, *others = (json.loads(Path(p).read_text()) for p in sys.argv[1:])
    ref = reference["steps"]
    groups = {"all": lambda s: True, "far": lambda s: not s["near"], "near": lambda s: s["near"]}
    before = None
    print(f"{reference['weightsUrl']} ({reference['profile']}): " + ", ".join(
        f"{name} {sum(s['hit'] for s in ref if test(s))}/{sum(map(test, ref))} hits" for name, test in groups.items()))
    for other in others:
        assert other["profile"] == reference["profile"] and len(other["steps"]) == len(ref)
        print(other["weightsUrl"])
        for name, test in groups.items():
            pairs = [(a, b) for a, b in zip(ref, other["steps"]) if test(a)]
            gaps = [math.dist(a["pointer"], b["pointer"]) for a, b in pairs]
            print(f"  {name:10} n {len(pairs):3} hits {sum(b['hit'] for _, b in pairs):3}  lost {sum(a['hit'] and not b['hit'] for a, b in pairs):2} "
                  f"gained {sum(b['hit'] and not a['hit'] for a, b in pairs):2}  gap px median {quantile(gaps, .5):6.2f} p90 {quantile(gaps, .9):7.2f} max {max(gaps):7.1f}  "
                  f"gesture same {sum(a['gesture'] == b['gesture'] for a, b in pairs)}")
        gaps = [math.dist(a["pointer"], b["pointer"]) for a, b in zip(ref, other["steps"])]
        print(f"  over 20 px: {sum(g > 20 for g in gaps)}")
        if before:
            differ = [(g, h) for g, h in zip(gaps, before) if g != h]
            closer = sum(g < h for g, h in differ)
            print(f"  closer than the file before on {closer} of {len(differ)}, z {(2 * closer - len(differ)) / math.sqrt(len(differ)):.2f}")
        before = gaps


if __name__ == "__main__":
    main()
