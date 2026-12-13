#!/usr/bin/env bash
# Run through the local compute broker. Nothing is installed by this script.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
: "${TMPDIR:?Set TMPDIR to a disposable build directory}"
scratch=$(mktemp -d "${TMPDIR%/}/ace-verification.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
tests="$root/verification/studio"
jar=${TLA2TOOLS_JAR:-"$HOME/.local/share/tla2tools/tla2tools.jar"}
export PYTHONPATH="$root${PYTHONPATH:+:$PYTHONPATH}"
"${LEAN:-lean}" -DwarningAsError=true --run "$tests/Timeline.lean" | "${PYTHON:-python3}" -B "$tests/compare.py"
cd "$scratch"
java -XX:+UseParallelGC -Xmx768m -cp "$jar" tlc2.TLC -workers "${COMPUTE_JOBS:-2}" -metadir "$scratch/states" \
  -config "$tests/Project.cfg" "$tests/Project.tla"
