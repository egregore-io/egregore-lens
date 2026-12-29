# Lens storage bridge

Nexus starts the Rust worker with `NEXUS_HOME`. The worker opens
`lens-bridge/lens.db` there. Its manifest uses `stateDir` and declares no
Nexus-managed tables or owned files. Enable, upgrade and worker startup
initialize the same private file. Disable and removal leave it in place
unless Nexus purges the state directory.

Only the local operator can use these five tools. The worker checks the
caller fields supplied by Nexus outside the arguments. Electron owns
the registry, grants and application rules. It must check permissions
before issuing any call. A subject identifies a revision counter and
does not restrict which rows a query can read.

## Calls

The host passes the corresponding LensStoreTransport object in
`params.arguments` for `lens__read`, `lens__batch` and `lens__changes`.
For `lens__receipt` it passes `{ "mutationId": "..." }`. A refusal returns
`{ "kind": "...", "refused": "..." }` in the result. The worker reports
`disk_full`, `storage_busy`, `read_only` and `storage_io` with fixed messages.
Other internal failures use the worker RPC error channel. An update or
delete requires at least one filter. Reads break ties by ascending rowid
within a snapshot. Restart pagination if the snapshot position changes.

`lens__tables` uses the same subject, expectedRevision and mutationId
as batch, with a tables array in place of operations. See
[the host's registry declaration](examples/registry.json) for a request
covering the five registry tables from Lens 36c3933a7. The host submits
this declaration and populates rows with batch. Rust has no built-in
registry entries. Changes are additive. A declaration may add tables,
columns, scalar defaults and unique keys. Omitting a column preserves
it. Incompatible redeclarations and failed guards roll back the whole
request. The bridge sets the reserved `_writer` column on row writes.

Each successful new batch or declaration stores one durable commit,
also used as its receipt. Retry with the exact same arguments and ID.
The original result retains its seq. The successful result's
`savedPosition` is the high-water mark of that transaction, even on
replay. Publish only after commit. Receipts and changes are retained
without pruning.

Use changes to recover from a gap or reconnect. Start at afterSeq,
continue from nextSeq until latestSeq is reached. A worker restart
changes bootEpoch and marks a mismatch as a gap, while returning
available events. An oversized historic notice returns an explicit
`event_too_large` gap and advances nextSeq through that notice. Rebuild
from a snapshot on a gap. A cursor ahead of storage requires a fresh snapshot.
waitMs never blocks. There is no timer. Local notifications depend on
the Nexus hooks integration.

A batch can guard the whole snapshot using `expectedSeq`. This guard runs
inside the write transaction after receipt lookup. A position mismatch
returns `stale_position`. This guard is excluded from the intent digest.

For a large batch send `{piece:{id,offset,length,data}}` to the same tool.
Use a fresh transfer ID, total UTF-8 byte length, and sequential 512 KiB
slices of the batch JSON, each encoded as standard base64. Intermediate
responses contain only the cumulative `received` byte count. Only the
final slice can commit. Pending uploads live in worker memory, limited
to 16 MiB each and 32 MiB in total. The next piece expires uploads idle
for 60 seconds. A worker restart discards unfinished uploads.

Read pages stop at the worker response byte budget. Advance the row
offset by the actual row count. An oversized first row returns empty
`rows` and a `piece` with offset, total length and base64 data. Repeat the
same read with `piece:{offset,seq}` at the next byte offset and the first
response's seq. Decode the concatenated bytes once as a single JSON row.
Here `truncated` means additional rows follow. A changed position returns
`stale_position` even if the original row disappeared.

## Build and test (Linux and Windows)

Requires Rust 1.93+ (matching `Cargo.toml`).

### Linux

```sh
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
```

Run `scripts/package-linux target/package` from `plugins/nexus-lens/` after
`cargo build --release --locked` to write `nexus-lens-0.2.2-linux-x64.tar.gz`
and its `.sha256` checksum (the archive contains only the generated
`nexus-plugin.json` with the resolved binary digest and `bin/nexus-lens`).
Run `scripts/build-and-package-linux` instead to execute tests, clippy, the
release build, `scripts/package-linux dist`, and also copy
[INSTALL.md](scripts/INSTALL.md) and `remove-lens` into `dist/`.
Nexus 0.3.1 discards successful lifecycle-hook output, so the removal helper
explains retention before invoking the CLI.

### Windows (PowerShell)

```powershell
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
```

The release executable is written to `target\release\nexus-lens.exe`.

## License

MIT License — see [LICENSE](LICENSE).
