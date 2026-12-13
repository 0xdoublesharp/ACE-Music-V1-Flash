"""Read a cargo-llvm-cov LCOV stream, excluding the trailing inline test modules."""

from pathlib import Path
import sys

DAEMON = Path("src/crates/acemusic/src/daemon")
MODULES = ["projects.rs", "projects/studio.rs", "voicebox.rs"]
files = {(DAEMON / name).resolve(): {} for name in MODULES}
current = None
for line in sys.stdin:
    if line.startswith("SF:"):
        current = files.get(Path(line[3:].strip()).resolve())
    if current is not None and line.startswith("DA:"):
        number, hits, *_ = line[3:].split(",")
        current[int(number)] = current.get(int(number), 0) + int(hits)
total = hit = 0
for path, rows in files.items():
    limit = len(path.read_text().split("\n#[cfg(test)]", 1)[0].splitlines())
    lines = [n for n in rows if n <= limit]
    if not lines:
        raise SystemExit(f"No coverage for {path}")
    missed = sorted(n for n in lines if not rows[n])
    total += len(lines)
    hit += len(lines) - len(missed)
    print(path.name, len(lines) - len(missed), "of", len(lines), "missed", missed)
print(f"Studio service {hit}/{total} lines ({100 * hit / total:.2f}%)")
if hit * 100 < total * 95:
    raise SystemExit("Studio service line coverage below 95%")
