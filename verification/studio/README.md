# Studio verification

Run from the repository root. These checks are opt-in. They use a local inference Python environment with NumPy, SciPy and SoundFile, Lean 4 with Std, Java 21 with TLC, Node 24, coverage.py 7, Cargo, cargo-llvm-cov and llvm-tools-preview. Set `LEAN` or `TLA2TOOLS_JAR` if the default executable or jar location differs. Point `ACEMUSIC_TEST_PYTHON` at the test interpreter. Coverage tools can live on a separate PYTHONPATH.

```sh
export TMPDIR=/Volumes/Scratch/ACE-Music-V1-Flash/tmp/verification
mkdir -p "$TMPDIR"
export PYTHON="$ACEMUSIC_TEST_PYTHON"
compute run --where local --class moderate --workload ace-studio-formal -- bash verification/studio/check.sh
compute run --where local --class heavy --workload ace-studio-coverage -- bash verification/studio/coverage.sh
```

## What the checks establish

- **Lean** proves the mixer’s half-open interval arithmetic for arbitrary natural frame indices. An overlap has positive length, fits both source and destination, aligns to the same timeline position and covers exactly the intersection. The empty case is equivalent to disjointness. Splitting a block preserves its covered positions. The unchanged-sample theorem assumes writes stay within the computed span. The executable comparison checks 8,470 inputs against the Python function used by the renderer. Tests exercise the actual crossfades and block boundaries. These proofs concern frame indices, independent of the floating-point filters or audio quality.
- **TLA+ and TLC** explore two editors with up to three edits each, including edits during a save. Each window has one in-flight snapshot. The server compares and commits the expected revision under one lock. A stale write leaves that editor dirty and reports a conflict. The model checks revision history, exact snapshot acknowledgements and eventual save or conflict under weak fairness. This is bounded model checking. Persistent I/O failure, crash recovery, multiple independent servers and manual conflict resolution are outside this model.
- **Coverage** requires 95% combined statement and branch coverage in the Python mixer and effects, 95% lines and 80% branches across the three JavaScript project editor modules, and 95% lines across the Rust project, media and Voicebox modules. The Rust check combines unit tests and the native HTTP fixture, excluding inline test modules. Use `--skip-rust` for fast editor and DSP iterations. The Rust gate can also run separately with `rust-coverage.sh`. The external Demucs process is stubbed in the HTTP fixture. These percentages exclude the rest of ACE, the native shell and model inference.

The normal CLI, desktop and service gates in the repository instructions still apply. No automated job downloads weights or runs a hosted songwriter as part of these checks.
