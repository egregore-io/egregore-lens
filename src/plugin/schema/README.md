# Lens Plugin Schema

This directory is the language-neutral source of truth for the Lens plugin
manifest contract.

The schema lives under `src/plugin/schema/` because it ships with `@lens/plugin`,
but it is not TypeScript-owned. Both TypeScript and Python generate or validate
from these files:

- `lens-plugin-manifest.v1.schema.json` — structural manifest contract.
- `lens-plugin-gate.v1.json` — gate error loci and exact fixes.
- `fixtures/*.json` — shared pass/fail corpus consumed by Vitest and Pytest.

Do not hand-edit generated TS or Python artifacts. Change the neutral schema or
gate metadata, then run:

```bash
node scripts/generate-plugin-schema.mjs
```

Use `--check` in CI to fail if generated files drift from the schema.

## Surface header descriptor declaration

A `contributes.surfaces[]` entry may declare `"header": "descriptor"`: the
surface supplies live title presentation for the H0 header through a factory
bound as `ctx.surfaces.bind(id, Render, { header })`. `"descriptor"` is the only
accepted value; anything else (another string, a different case, a boolean,
`null`, an object) is refused. The plugin gate requires the factory exactly
when the surface declares it and rejects an undeclared factory. The manifest has
no explicit custom title seat, so it cannot express the `HeaderControls` +
descriptor conflict; that conflict is rejected at registration for bundled
contributions. `headerRightControls` coexists with `header`. See
`docs/contracts/surface-header-descriptor.md`.

## Project integration runtime-link writes

A `contributes.projectIntegrations[]` entry may declare
`"runtimeLinks": { "write": ["<kind>", ...] }`. The list is non-empty and
unique, and every kind matches `^[a-z0-9][a-z0-9._-]{0,63}$`, the same token
rule Projects runtime-link storage enforces (a Python test pins the two
together). No other `runtimeLinks` field is accepted. Omitting `runtimeLinks`
keeps the integration read-only. The declaration is read by the host from the
manifest only; a plugin cannot add it at bind time.

## Project integration Fleet declaration

A `contributes.projectIntegrations[]` entry may declare
`"fleet": { "kinds": ["<kind>", ...], "label": "<label>" }`: the runtime link
kinds that are Fleet members of a project (for example linked agents) and a
human label for them. `kinds` is non-empty and unique and uses the same token
rule as `runtimeLinks.write`; `label` is non-blank, at most 64 characters, with
no control characters. No other `fleet` field is accepted. The host reads it
from the manifest only, so it can list linked entries while the plugin is not
active; the plugin binds the matching `fleet` source at activation.

## Reference kinds

A `contributes.referenceKinds[]` entry declares a kind of reference the plugin
resolves in text it does not own (chats, documents):
`{ "id", "title", "grammar", "prefix"?, "surface" }`. It is presentation only.

- `grammar` is a host grammar, never a plugin pattern: `at-name` (`@name` or `@name@node`),
  `hash-name` (`#name`) or `prefixed-hex` (`<prefix>` then 16 to 64 lowercase
  hex digits; `prefix` is 1 to 8 lowercase letters and `_`, and only this
  grammar takes one). One id and one grammar per kind; a grammar another
  plugin already holds leaves the kind unbound.
- `surface` is the only declared surface a reference can open. An ordinary
  open takes flat params (strings, finite numbers, booleans, null).
- The plugin binds an owner per declared id at activation:
  `ctx.references.bind(id, { index(scope), confirm(token, entry, scope), subscribe? })`.
  Binding an undeclared id, or leaving a declared one unbound, fails activation.
- `index(scope)` answers for ONE surface's scope (its exact Gateway, or a
  project and the runtime links this plugin stamped there) which tokens name
  something, with the owner's ids and labels. No answer, an unknown token or an
  ambiguous one is plain text.
- On click the host asks the owner to `confirm` the same identity in the same
  scope. It accepts flat params or a single `{ sideChat: target }` field for
  a bound right-panel chat. The latter uses the C35 side-open target shape
  and checks the reference's declared surface, its restorable params and
  the activation's resolver before opening or refocusing the bound tab.
- A kind lives as long as its activation: deactivation, a replacing
  activation or a disabled plugin draws it as plain text again.

## Plugin interop v1

`interop` is optional. `exports` declares versioned contracts and their named
operations; `dependencies` declares the exact operations a caller intends to
use. A dependency selects exactly one of `pluginId` or `provider: "select"`.
The latter is a host-managed provider choice, never an implicit first match.
Dependencies carry `feature`, `reason`, and the boolean `required`; exports
carry operation titles, descriptions, permission copy, effect, handler location,
and input/output schemas. The host gates `plugins:discover` and `plugins:invoke`
separately from user consent. Declaring a dependency is not a grant.

Wire names are camelCase only. Private Python aliases are not accepted. IDs
use ASCII lowercase `[a-z][a-z0-9._-]*` (1–128 characters); plugin IDs retain
the existing reverse-DNS pattern. Versions are integers 1–2147483647.
There are at most 32 exports, 32 dependencies, and 64 operations per entry.
Contract/version pairs and operation IDs within a contract are unique.
Dependencies are unique by provider selector/contract/version; requested
operation IDs are unique. Titles/feature labels are 1–200 Unicode scalar
characters; descriptions/reasons are 1–2048. Entire interop declarations are
limited to 64 KiB of compact UTF-8 JSON.

### Exact input/output schema subset

Each schema is an object with one mandatory `type`: `object`, `array`,
`string`, `number`, `integer`, `boolean`, or `null`. Type unions and boolean
schemas are not supported. Apart from `type` and scalar `enum`, the only
permitted keywords are:

| Type | Keywords |
| --- | --- |
| object | `properties`, `required`, `additionalProperties` |
| array | mandatory `items`, `minItems`, `maxItems` |
| string | `minLength`, `maxLength` |
| number / integer | `minimum`, `maximum` |
| boolean / null | none |

`properties` has at most 64 nonempty names (1–128 Unicode scalar characters),
each mapping to another subset schema. `required` contains unique declared
property names. `additionalProperties` is boolean only and defaults to true.
Array `items` is a single subset schema, not a tuple. Length/count bounds are
integers 0–1000000; numerical bounds are finite JSON numbers. Lower bounds
cannot exceed upper bounds. String length counts Unicode scalar characters.
`enum` contains 1–64 unique scalar values matching the declared type and its
bounds; object/array enum values are not supported. Booleans are not numbers.

Numbers use the portable binary64 subset: finite non-integral binary64 values
are allowed; every integral value must be within `[-9007199254740991,
9007199254740991]`. This applies to schemas, enums, bounds, and all request/result
values, including undeclared additional properties. Negative zero is rejected,
not silently normalized; the Python manifest parser preserves lexical `-0`
until validation. Positive zero and finite subnormal fractions remain valid.
Object keys `constructor`, `prototype`, and `__proto__` are reserved everywhere
in interop schemas, descriptors, and data, including schema property maps.

Every schema is limited to 64 KiB compact UTF-8 JSON, 256 schema nodes, and
depth 8 (root depth zero). All other keywords are rejected, including `$ref`,
`$defs`, `$id`, `$schema`, `format`, `pattern`, combinators, and annotations.
There is no reference resolution, network access, coercion, or default-value
injection. Plain JSON validation additionally bounds depth to 32, structural
nodes to 10000 (keys included), and data to 256 KiB; the broker may enforce
smaller per-request/aggregate limits. Nonfinite numbers, non-JSON objects,
cycles, non-string keys, and unpaired Unicode surrogates are rejected.

The neutral JSON Schema defines descriptor structure. The generated gates call
`schema/interop.ts` and `lens.plugin.interop_schema` for the bounded schema
subset and cross-field uniqueness checks; both consume identical descriptor
definitions emitted by the generator and run the same fixture corpus.

### Host authority and wire lifecycle

The Python manifest loader installs every admitted manifest into the host
catalog, including frontend-only and failed registrations. Invalid or over-limit
installations fail individually; no sibling is taken down. Backend exports bind
with `host.export_operation(contract, version, operation, fn)`. A handler accepts
`(args, context)`; `context.cancelled` is a cooperative `threading.Event`, and
`context.deadline` is a monotonic deadline. Async functions are supported; sync
functions run in the executor and recheck cancellation before entering the
handler. Missing or undeclared bindings fail activation.

`plugins.interop_bootstrap` is kernel-private. The kernel retains its management
lease and each plugin's caller/owner leases; plugin contexts receive only scoped
`list`, `invoke`, and `bind` closures. This is the existing trusted in-process
extension model, not isolation from arbitrary hostile code with raw transport or
Python access. Never give plugins bootstrap or management records.

Public invoke requests are exactly `{pluginId, contract, version, operation,
args}`. `plugins.interop_begin` accepts that request with the captured caller
lease and returns `{invocationId, handler}`. Backend execution is host-run.
Frontend execution requires `interop_dispatch` with the provider owner lease;
the response adds trusted `callerPluginId` and remaining `deadlineMs`. The
provider reports actual settlement with `interop_complete` (`value` or
`failed: true`). Only `interop_result`, scoped to the original caller lease,
discloses the result. Grants and activation are checked at dispatch, completion,
and disclosure. `interop_result` never waits inside an IPC worker: it returns
`{state: "pending", retryAfterMs: 50}` or `{state: "completed", value}` inside
the normal success envelope. Kernel adapters honor that polling interval and
stop on completion, cancellation, or error. This leaves Electron's four invoke
workers available for handler completion, cancellation, and permission changes.
Completed results support one consumption, not replay. Direct Python
`broker.invoke`/`result` may await internally and support one waiter; they are
not the IPC result command.

Public binding is `bind(contract, version, operation, handler)`. Kernel
registration collects individual bindings and sends the full declared frontend operation set through
`interop_bind_frontend`; `interop_activate` follows only after all handlers are
bound. `interop_deactivate` signals outstanding work. An unchanged bootstrap is
stable; reinstall rotates leases, so a stale kernel must refresh bootstrap and
rebind, never retry a dispatched invocation automatically.

Human management uses separate `interop_catalog`, `interop_decisions`,
`interop_set_discovery`, and `interop_set_decision` commands guarded by the
management lease. Discovery and operation access independently start `pending`;
only `allow` authorizes. `deny` and `revoke` remain distinguishable. Omitting
`operation` from a management decision expands to currently consumed operations,
never a wildcard. Pair decisions show only operations the caller declares.
Catalog/decision pages are `{items, nextCursor}`; public catalog pages omit
discovery decisions and all leases.

Identities and decisions persist in the Lens-owned SQLite database
`<Lens data root>/plugin-interop/authority.sqlite3`, never plugin storage.
The root honors `LENS_DATA_HOME`, then `XDG_DATA_HOME`, then the home default.
The SQLite connection supports boot-thread construction followed by AnyIO
portal-thread dispatch; an `RLock` serializes complete store transactions.
Same-install restart reuses identity and unchanged operation grants; removal or
replacement retires identity. Changed consumed access/schema invalidates its
grant. Unrelated plugin version/display changes do not invalidate a grant.
New operations cannot inherit interface-wide approval.

Host limits: 256 admitted installations, 128-character IDs, 256 KiB raw
manifests, 192 KiB metadata pages, 64 KiB request/result JSON, depth 24 and
10000 request/result structural nodes, 16 global and 4 per-caller invocations,
2 MiB reserved aggregate payload (each call reserves a full result budget),
and a fixed 15-second deadline. Display-only catalog name/version strings are
bounded to 1024/128 characters. No pending execution queue is accepted beyond
these slots. Timeout/cancel/revoke after dispatch can mean outcome unknown;
there is no automatic retry or claim of forcibly joining in-process work.
Running backend and frontend work retains its slot until actual settlement,
even after the caller has cancelled or timed out. Frontend adapters must report
settlement in `finally`; an abandoned/hung handler intentionally consumes its
bounded slot until settlement or host restart. `interop_status` gives the owner
its cancellation signal. A retired owner lease may settle/status only its old
invocations, not start new work or disclose results.

Operation data must also round-trip exactly through the existing command JSON
normalizer and Electron output guard, including the actual response wrappers.
With default host settings this allows at most 2000 items per list and depth 21
for operation data (root depth zero; three transport wrapper levels consume the
remaining depth budget). Requests are checked before dispatch, results before
storage/disclosure. Every success envelope—including bootstrap, catalog, and
management projections—is preflighted against the existing host's depth,
string, list, and line limits. Nonrepresentable payloads return a sanitized
`transport_limit` error, never a successful truncated or stringified value.
Configured host limits can be stricter; no global transport limit is increased.
Admission preflights the actual invocation-handle/handler reply before reserving
capacity or scheduling backend work. Frontend dispatch preflights its complete
metadata/args reply before claiming execution ownership. A failed preflight has
no operation effect and reports `outcomeUnknown: false`; failure after actual
dispatch retains the conservative `outcomeUnknown: true` signal.
