#!/usr/bin/env bash
# Model-free DS production checks. Run inside one local compute slot.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${TMPDIR:?Set TMPDIR to a disposable build directory}"
: "${ACEMUSIC_TEST_PYTHON:?Select an inference environment with coverage.py}"
work=$(mktemp -d "${TMPDIR%/}/ace-studio.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
export COVERAGE_FILE="$work/.coverage"
"$ACEMUSIC_TEST_PYTHON" -m coverage run --branch -m unittest src.tests.test_ds_soundtrack
"$ACEMUSIC_TEST_PYTHON" -m coverage report --precision=2 --fail-under=95 \
  --include='acemusic/soundtrack.py,acemusic/effects.py'
node --test --experimental-test-coverage --test-coverage-lines=95 --test-coverage-branches=80 \
  --test-coverage-include=src/web/arrange.js --test-coverage-include=src/web/production.js \
  --test-coverage-include=src/web/projects.js src/tests/web/{production,projects}.test.cjs | tee "$work/node.txt"
for file in arrange.js production.js projects.js; do
  grep -Fq "$file " "$work/node.txt" || { echo "Missing coverage for $file" >&2; exit 1; }
done
if [[ "${1:-}" != "--skip-rust" ]]; then bash verification/studio/rust-coverage.sh; fi
