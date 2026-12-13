#!/usr/bin/env bash
# Only the instrumented binary may write to this fresh target. No user library is used.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${TMPDIR:?Set TMPDIR to a disposable build directory}"
: "${ACEMUSIC_TEST_PYTHON:?Select an inference environment}"
export CARGO_TARGET_DIR
CARGO_TARGET_DIR=$(mktemp -d "${TMPDIR%/}/ace-cov.XXXXXXXX")
trap 'rm -rf -- "$CARGO_TARGET_DIR"' EXIT
export CARGO_BUILD_JOBS=${COMPUTE_JOBS:-3}
export RUST_TEST_THREADS="$CARGO_BUILD_JOBS"
eval "$(cargo llvm-cov show-env --sh)"
cargo build --locked
cargo test --locked --bin acemusic -- daemon::projects daemon::voicebox
ACEMUSIC_TEST_BINARY="$CARGO_TARGET_DIR/debug/acemusic" \
  "$ACEMUSIC_TEST_PYTHON" src/tests/cli/service.py -k test_ds_
cargo llvm-cov report --lcov | "$ACEMUSIC_TEST_PYTHON" verification/studio/rust-lines.py
