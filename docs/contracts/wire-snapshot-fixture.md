# Wire snapshot fixture Contract - standard-contract spec

Status: RATIFIED (liv, 2026-07-04) - authored percy - countersigned cara
Tracker row: C12 in /home/developer/Projects/egregore-lens/internal/trackers/missing-contracts-hunt.md
Reference implementation of the pattern: /home/developer/Projects/egregore-lens/internal/design/header-contract.md
> **Tracker** · row C12 · stage: **🟩 DONE** · spec: percy · build: percy
> 🟩 ENFORCED — merged; producer+resolver share the schema, identity hard-required, fixture validated at boot
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision - what owns this seam

The wire snapshot fixture schema is owned by the wire testing runtime under
/home/developer/Projects/egregore-lens/src/testing/wire/. The producer,
fixture, app boot, resolver, and capture script all consume one schema.

The tracked fixture lives at
/home/developer/Projects/egregore-lens/src/testing/fixtures/wire/nexus-snapshot.json. The producer is
/home/developer/Projects/egregore-lens/scripts/nexus-wire-snapshot.mjs. The current resolver types are
in /home/developer/Projects/egregore-lens/src/testing/wire/snapshot.ts.

This contract does not make the wire fixture a runtime truth source. It is a
deterministic dev/test snapshot used only by `?wire=1` and capture scripts.
Electron, Python, and the gateway must remain absent from the wire boot path.

## 1. The derived record

The contract record is `WireSnapshotFixture`.

```ts
type WireThread = {
  name: string;
  members?: readonly string[];
  lastAt?: number | null;
};

type WireMember = {
  agentId?: string | null;
  kind?: string | null;
  tier?: string | null;
  name: string;
  sessionId: string;
  agent?: string | null;
  role?: string | null;
  presence?: string | null;
  currentWork?: string | null;
};

type WireHistoryEntry = {
  messageId?: string | null;
  from: string;
  when: number;
  summary?: string | null;
  body: string;
};

type WireRuntime = {
  name?: string | null;
  runtimeId?: string | null;
  agentId?: string | null;
  harness?: string | null;
  transport?: string | null;
  presence?: string | null;
  cwd?: string | null;
  startedAt?: number | null;
  lastHeartbeat?: number | null;
  capabilities?: readonly string[];
};

type WireObserveEvent = {
  role?: string | null;
  from?: string | null;
  when: number;
  text?: string | null;
  body?: string | null;
};

type WireSession = {
  agent?: unknown;
  runtimes?: readonly WireRuntime[];
  dm?: readonly WireObserveEvent[];
};

type WireSnapshotFixture = {
  capturedAt?: number;
  gatewayUrl: string;
  identity: string;
  threads: WireThread[];
  members: WireMember[];
  histories: Record<string, WireHistoryEntry[]>;
  sessions: Record<string, WireSession>;
};
```

This shape matches the current exported types in
/home/developer/Projects/egregore-lens/src/testing/wire/snapshot.ts:9 and the producer output sketch in
/home/developer/Projects/egregore-lens/scripts/nexus-wire-snapshot.mjs:7.

## 2. Derivation rules

Inputs:

1. Real Nexus gateway reads performed by
   /home/developer/Projects/egregore-lens/scripts/nexus-wire-snapshot.mjs.
2. Tracked JSON fixture at
   /home/developer/Projects/egregore-lens/src/testing/fixtures/wire/nexus-snapshot.json.
3. `?wire=1` app boot in
   /home/developer/Projects/egregore-lens/src/testing/wire/WireApp.tsx:25.
4. Snapshot resolver in
   /home/developer/Projects/egregore-lens/src/testing/wire/snapshot.ts:177.
5. Capture script in
   /home/developer/Projects/egregore-lens/scripts/wire-capture-v2.mjs.

Rules:

1. The producer writes exactly one tracked path:
   /home/developer/Projects/egregore-lens/src/testing/fixtures/wire/nexus-snapshot.json.
   No fallback chain is legal.
2. The producer emits `gatewayUrl` and `identity`. `identity` is the first human
   member name when present, else `"operator"`. Current evidence:
   /home/developer/Projects/egregore-lens/scripts/nexus-wire-snapshot.mjs:59.
3. The wire boot dynamically imports the tracked JSON fixture and casts it to
   the schema type only after the schema gate has passed. Current boot path:
   /home/developer/Projects/egregore-lens/src/testing/wire/WireApp.tsx:25.
4. The wire boot pre-seeds plugin storage identity from the fixture before the
   app runtime starts. Current evidence:
   /home/developer/Projects/egregore-lens/src/testing/wire/snapshot.ts:113.
5. The resolver never calls Electron, Python, or the gateway while wire mode is
   active. It consumes only the installed snapshot. Current evidence:
   /home/developer/Projects/egregore-lens/src/testing/wire/snapshot.ts:146.
6. Write-like verbs mutate only the in-memory installed snapshot, never the
   tracked fixture and never the live gateway. Current tests:
   /home/developer/Projects/egregore-lens/src/testing/wire/snapshot.test.ts:108.
7. Unknown snapshot verbs fail loudly through the canonical plugin backend
   failure reporter, then reject. Current test:
   /home/developer/Projects/egregore-lens/src/testing/wire/snapshot.test.ts:139.

## 3. Invariants (testable statements - each becomes a conformance test)

I1. The tracked fixture validates against `WireSnapshotFixture` before `?wire=1`
can boot.

I2. The producer output validates against the same schema as the resolver input.
The producer comment, fixture JSON, and resolver types may not drift.

I3. `gatewayUrl` and `identity` are required in every tracked fixture and every
producer output. A fixture missing either field is red; consumers must not
synthesize compatibility fallbacks for absent identity.

I4. `threads[].name`, `members[].name`, `members[].sessionId`,
`histories[*][].from`, `histories[*][].when`, `histories[*][].body`, and
`sessions` are schema-owned. A fixture missing any required field is red.

I5. In wire mode, supported Nexus read verbs (`status`, `threads`, `members`,
`thread_history`, `runtimes`, `observe_tail`, `search`) resolve from the
installed snapshot and do not fall through to the backend bridge.

I6. In wire mode, supported Nexus write-like verbs (`create_thread`, `post`,
`prompt`, `login`, `first_boot`) mutate or read only the in-memory snapshot.

I7. Unknown namespace or verb is a loud schema/resolver gap. The wrapper reports
via the canonical backend failure reporter before rejecting.

I8. `window.__lensWire.snapshot` exposes the installed snapshot used by the
resolver, not a separately parsed copy.

I9. Gate location: fixture validation lives beside
/home/developer/Projects/egregore-lens/src/testing/wire/snapshot.test.ts and must run in the focused
wire test suite before capture scripts are trusted.

## 4. Silent-violation mode this kills

The Phase 1 wire boot made the snapshot load-bearing: the app can now render
real plugin surfaces in a plain browser with no Electron, Python, or gateway.
Without a single schema, the producer can emit a field the resolver never reads,
or the resolver can require a field the producer never emits. That failure
shows up as a blank wire, a blocked wizard, missing rows, or a capture that
looks like a product regression.

This contract turns producer/resolver/fixture drift into a focused red test
before any screenshot gate or Liv parity pass.

## 5. Out of scope

- This contract does not define live Nexus gateway API compatibility. It only
  defines the tracked fixture consumed by wire mode.
- This contract does not define screenshot parity criteria. Capture evidence is
  produced by /home/developer/Projects/egregore-lens/scripts/wire-capture-v2.mjs, but visual ratification
  is a separate gate.
- This contract does not allow production code to consume the fixture. `?wire=1`
  remains DEV-only.
