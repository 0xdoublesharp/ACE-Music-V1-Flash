"""Compare the proved Lean overlap with the production mixer on a bounded domain."""

import sys
from itertools import product

from acemusic.soundtrack import overlap


def compare(rows):
    count = 0
    for p, n, a in product(range(10), range(11), range(11)):
        for b in range(a, 12):
            value = overlap(p, n, a, b)
            rendered = "-" if value is None else ",".join(map(str, value))
            want = f"{p} {n} {a} {b} {rendered}"
            actual = next(rows, "").strip()
            if actual != want:
                raise SystemExit(f"Lean gave {actual!r}, Python gave {want!r}")
            count += 1
    if next(rows, None) is not None:
        raise SystemExit("Unexpected extra rows from Lean")
    print(f"Lean and mixer agree on all {count} interval examples")


if __name__ == "__main__":
    compare(sys.stdin)
