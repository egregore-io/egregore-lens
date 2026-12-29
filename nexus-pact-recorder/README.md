# nexus-pact-recorder

Optional PACT recording plugin for Nexus.

This repository contains:

- `integrations/pact-recorder/` — the Python package (`egregore-nexus-pact-recorder`, module `nexus_pact_recorder`, Python 3.11+) implementing the dedicated JSONL subprocess recorder boundary, hook runner, backfill, and read-only history service. See [integrations/pact-recorder/README.md](integrations/pact-recorder/README.md) for full protocol and recovery details.
- `plugins/pact-recorder/` — the Rust plugin crate (`nexus-pact-recorder`, Rust 1.93+) linking `pactree` directly without Python.

## External dependency note (`pactree`)

- The Python package imports cleanly and runs its non-native unit tests without `pactree`. Tests that require the native `pactree` engine fail or skip unless a compatible `pactree>=0.0.2` binding is installed.
- The Rust crate at `plugins/pact-recorder/` declares `pactree = { path = "../../../../pactree" }` and therefore requires a sibling checkout of the `pactree` crate alongside the repository root to compile standalone.

## Build and test

### Linux

Python package checks and standalone unit tests (no external `pactree` required):

```sh
PYTHONPATH=integrations/pact-recorder/src python3 -m nexus_pact_recorder --help
PYTHONPATH=integrations/pact-recorder/src:integrations/pact-recorder/tests python3 -m unittest -v test_evidence test_hook_codec test_pipeline_codec test_pipeline_producers test_protocol
```

When a compatible `pactree>=0.0.2` native binding is installed, run the full suite:

```sh
PYTHONPATH=integrations/pact-recorder/src python3 -m unittest discover -s integrations/pact-recorder/tests -v
```

To run the cross-component recording event-kinds contract parity tests against an explicit `egregore-nexus` checkout (Linux):

```sh
NEXUS_REPO_ROOT=/path/to/egregore-nexus \
  PYTHONPATH=integrations/pact-recorder/src:integrations/pact-recorder/tests \
  python3 -m unittest -v test_recording_event_kinds_contract
```

Rust plugin crate (when a sibling `pactree` checkout is present at the path declared in `plugins/pact-recorder/Cargo.toml`):

```sh
cargo test --manifest-path plugins/pact-recorder/Cargo.toml --locked
cargo build --manifest-path plugins/pact-recorder/Cargo.toml --release --locked
```

### Windows (PowerShell)

Python package checks and standalone unit tests (no external `pactree` required):

```powershell
$env:PYTHONPATH = "integrations/pact-recorder/src"
python -m nexus_pact_recorder --help
$env:PYTHONPATH = "integrations/pact-recorder/src;integrations/pact-recorder/tests"
python -m unittest -v test_evidence test_hook_codec test_pipeline_codec test_pipeline_producers test_protocol
```

When a compatible `pactree>=0.0.2` native binding is installed, run the full suite:

```powershell
$env:PYTHONPATH = "integrations/pact-recorder/src"
python -m unittest discover -s integrations/pact-recorder/tests -v
```

To run the cross-component recording event-kinds contract parity tests against an explicit `egregore-nexus` checkout (Windows PowerShell):

```powershell
$env:NEXUS_REPO_ROOT = "C:\path\to\egregore-nexus"
$env:PYTHONPATH = "integrations/pact-recorder/src;integrations/pact-recorder/tests"
python -m unittest -v test_recording_event_kinds_contract
```

Rust plugin crate (when a sibling `pactree` checkout is present at the path declared in `plugins/pact-recorder/Cargo.toml`):

```powershell
cargo test --manifest-path plugins/pact-recorder/Cargo.toml --locked
cargo build --manifest-path plugins/pact-recorder/Cargo.toml --release --locked
```

## License

MIT License — see [LICENSE](LICENSE).
