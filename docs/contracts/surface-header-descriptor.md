# Surface header descriptor

Status: IN BUILD. The manifest declaration and gate, the host seat, the
kernel identicon primitive and the first consumer (Nexus conversation) are
implemented in source with tests. Running-app verification pending.
Owner: workbench header (H0) and the plugin surface plane.
Registry: [00-index.md](./00-index.md) (row C36). Parent seat:
[header-seating.md](./header-seating.md) (H0).

A surface may supply live, declarative presentation for its own header title:
a title, a leading mark, a subtitle and a status. It is rendered THROUGH the
existing H0 header title seat. It is not a second header, not arbitrary
replacement chrome, and the chrome names no surface or plugin.

## Pane tab avatars (T-1535)

A tab may display the verified leading avatar from its own descriptor, including
while inactive. It shares the title seat’s registration and instance lifetime.
A missing or invalid descriptor, a descriptor without an avatar, or an identity
change falls back to the contribution icon until the current instance supplies
an avatar. Tab labels, presence and close actions remain pane-owned.

## What already existed

- Title text: `ctx.nav.openSurface(id, params, {title})` and a mounted
  `updateParams({}, {title})` set the pane instance title, which the
  auto-generated extension header fallback renders with the extension logo.
- `ExtensionSurfaceContribution.HeaderControls` (explicit custom title seat)
  and `HeaderRightControls` (right zone).
- No seat for title-leading content, subtitle or status existed for manifest
  plugins: `SurfaceBindOptions`, the manifest schema, the gate and the lazy
  adapter only carried `HeaderRightControls`.

## Declaration and gate

A manifest surface entry declares that it supplies a header descriptor:

```json
{ "id": "conversation", "slot": "main", "header": "descriptor" }
```

- `"descriptor"` is the only accepted value. Any other string (including
  another case), a boolean, `null` or an object is refused with
  `surfaceHeaderInvalid` (`header must be "descriptor"`). Shared fixtures
  `src/plugin/schema/fixtures/*surface-header*.json` run in Vitest and Pytest.
- The plugin binds the factory with
  `ctx.surfaces.bind(id, Render, { header })`. The gate requires the factory
  exactly when the surface declares it and rejects a factory on a surface that
  does not declare it, both ways, at activation (gate-error panel in the
  plugin's own surfaces).
- Bundled contributions declare through the same contribution field
  (`header: "descriptor"`) and supply the factory as `headerFactory`. The
  registration door rejects a declaration without a factory, a factory without
  a declaration, and a surface that declares both an explicit custom
  `HeaderControls` title seat and a descriptor.
- The manifest has no explicit custom title seat (`HeaderControls` cannot be
  declared in `lens-plugin.json`; an unknown field is `extraField`), so the
  `HeaderControls` + descriptor conflict can only arise for bundled
  contributions and is enforced there.
- `headerRightControls` coexists with `header`; it is not a title declaration.
- Non-participating surfaces are unchanged.

## Descriptor v1

All fields optional. The host enforces the bounds.

```ts
type SurfaceHeaderGlyphId =
  "agent" | "chat" | "thread" | "terminal" | "file" | "folder" | "web";

type SurfaceHeaderDescriptor = Readonly<{
  title?: string;     // plain text, max 120
  subtitle?: string;  // plain text, max 80
  leading?:
    | Readonly<{ kind: "glyph"; id: SurfaceHeaderGlyphId }>
    | Readonly<{ kind: "avatar"; seed: string }>;  // opaque seed, max 256
  status?: Readonly<{
    tone: "neutral" | "positive" | "warning" | "danger";
    label: string;    // max 40
  }>;
}>;
```

Validation (host, every read):

- The descriptor and every nested object must be plain objects with only the
  fields above. An extra field, a wrong type, an unknown glyph id, an unknown
  tone or `kind`, a bound exceeded, or an empty value makes the WHOLE
  descriptor absent. A field whose value is `undefined` counts as omitted.
- `title`, `subtitle` and `status.label`: control characters (Unicode Cc) are
  removed, then the text is trimmed; the result must be 1 to the bound in
  Unicode code points (title 120, subtitle 80, label 40).
- `leading.seed`: 1 to 256 code points, and no control characters at all (a
  seed is opaque identity, so it is refused, not rewritten).
- The aggregate UTF-8 size of the validated descriptor, as JSON, is at most
  1 KiB (1024 bytes).
- No image `src`, network or file source, handler or markup can be expressed.
  `status.tone` is presentation only; the host gives it no provider meaning.
- `avatar` is drawn by the kernel's shared identicon primitive from the opaque
  seed. Seed derivation and any identity or override policy stay in the
  provider.

## Shared identicon primitive (kernel-owned)

The deterministic identicon previously drawn only inside the Nexus plugin is
extracted, unchanged, into the kernel (`identiconSeed`, `identiconMark`,
`IdenticonMark`, `Identicon({seed, className})`). It is pure presentation: no
context, state, network, authority or grant, and it adds no class of its own.
It is part of the public `@lens/plugin` door (`src/plugin/index.ts`), which
now carries types, frozen constants and pure presentation primitives.

- Its home is the design layer:
  `src/ui/design/primitives/display/Identicon.tsx`, also exported by name
  from `@/ui/design/primitives`, so core features draw it without a plugin
  import. The file imports nothing. `src/plugin/presentation/identicon.tsx`
  is a pure compatibility re-export of it (no drawing code); `@lens/plugin`
  and every existing importer keep that path and get the same function
  objects. The algorithm, its output and every consumer's seed policy are
  unchanged; the move grants nothing.
- Its two seed-derived colours (the hue from the seed hash) are a documented
  algorithmic-colour exception to the design-token rule, kept so the golden
  output stays byte-identical. They are not a theme palette: each carries a
  trailing `lens-style-allow` note in that file, and no check script, style
  baseline or token registry entry changes for them.
- The host header draws descriptor avatars with it directly, never by
  importing plugin code (`HeaderAvatar` in
  `src/stores/extensions/extensionPaneContributions.tsx`, the one injected
  drawing door of the renderer).
- `plugins/lens.nexus/ui/identicon.tsx` is a compatibility wrapper that
  imports ONLY `@lens/plugin`, keeps its historical exports
  (`identiconSeed`, `identiconMark`, `IdenticonMark`, `Identicon({name,
  className})`) and its `nx-identicon` class handling, and draws nothing
  itself. No other plugin rendering is migrated.
- Avatar seed derivation, overrides and identity selection stay in the
  provider; the descriptor carries only the validated opaque seed.
- Golden output captured from the plugin at 8882dfb9, before the extraction
  (`src/plugin/__tests__/fixtures/identicon-golden.json`: empty, ASCII,
  agent-id, non-ASCII, astral and 256-character seeds), is reproduced by the
  kernel (`src/plugin/__tests__/identicon.test.tsx`) and by the wrapper
  (`plugins/lens.nexus/ui/identicon.extraction.test.tsx`, which also pins the
  wrapper's only import to `@lens/plugin`). The kernel test also proves the
  same function objects and the same golden output through `@lens/plugin`,
  the re-export, the primitive and its barrel, that the primitive imports
  nothing and the re-export draws nothing, and that exactly the two
  seed-derived colour lines carry the allow note.

## Instance-bound factory

```ts
type SurfaceHeaderInstance = Readonly<{
  surfaceInstanceId: string;
  params: Readonly<Record<string, string>>;  // frozen snapshot, string params only
}>;
type SurfaceHeaderHandle = {
  getSnapshot(): SurfaceHeaderDescriptor | null;  // stable until it changes
  subscribe(listener: () => void): () => void;
  dispose?(): void;
};
type SurfaceHeaderFactory = (instance: SurfaceHeaderInstance) => SurfaceHeaderHandle;
// SurfaceBindOptions.header?: SurfaceHeaderFactory  (beside HeaderRightControls)
```

- One handle per mounted pane instance and params generation. Two panes of
  one surface, inactive panes, a params retarget, reactivation and late
  callbacks never mirror each other.
- Commit-owned lifetime: the factory runs from a committed effect, never during
  render, so an abandoned render creates nothing. A params change is a new
  generation: the old handle is unsubscribed and disposed exactly once, its
  late notifications are ignored, and a new handle is created. Rendering the
  same pane in more than one place shares one owner. Unmount, plugin
  deactivation and retry retire the handle the same way. Correct under React
  StrictMode (one live owner).
- Registration-owned lifetime: a handle never outlives the contribution
  registration its factory came from. Removing the extension or replacing the
  contribution (including re-registering the same factory or the same
  contribution object: a registration is the exact registered extension record
  plus its surface, not the reused object) retires every owner
  of that registration synchronously, through the extension registry, with the
  seat still mounted and no UI event; unsubscribe and `dispose` run once, late
  provider notifications are ignored, the seat shows the fallback, and the
  retired registration is never acquired again. A replacement renders through
  its own seat the next time the header resolves the contribution.
- The provider-interaction rule (one helper, `providerStep` in
  `src/stores/extensions/surfaceHeaderProviderStep.ts`, used by the generic
  owner and by the manifest lazy handle). Provider code runs inside contained
  steps: throws are caught, and the exact captured owner (for the lazy handle:
  the exact captured record and activation) is checked for currency when each
  step finishes.
  - A step is either one provider call (the factory, `subscribe`,
    `getSnapshot`) or one read TRANSACTION. `captureHeaderHandle` reads a
    handle's `getSnapshot`, `subscribe` and `dispose`; descriptor validation
    reads a descriptor's fields. Both read each property once into plain
    values, all inside a single step. Reads inside a transaction are not
    checked one by one; the check runs once, after the transaction.
  - The check runs BEFORE anything a step produced is adopted, stored or
    returned, and before the next ordinary provider call (subscribe after the
    capture, the validation after `getSnapshot`). A captured method is never
    re-read.
  - After retirement the only provider code that may still run is cleanup of
    what arrived late, called once and never adopted: a handle returned after
    retirement is disposed once, with no subscription and no read; an
    unsubscriber returned after retirement runs once; a snapshot produced while
    its owner or activation retired is never returned or shown; a successor is
    never touched.
  - The lazy handle returns a validated frozen descriptor, so the host's own
    validation runs no provider code. Contribution fields (`header`,
    `headerFactory`, `HeaderControls`) are read once at registration and once
    at contribution build, never per render.
- Isolation: throws from the factory, `getSnapshot`, `subscribe`, the
  unsubscribe function and `dispose` are caught for that instance and mean
  "descriptor absent"; they never break the header or another pane.

## Precedence through H0

1. An explicit custom `HeaderControls` on a contribution keeps precedence.
2. Otherwise a declared descriptor replaces only the auto-generated extension
   header fallback, filling title, leading, subtitle and status.
3. No descriptor declared, or absent, invalid, unavailable or throwing: the
   fallback exactly as before (instance title, else the surface label, with
   the extension logo).

- Field-level fallback: no `title` shows the instance title; no `leading`
  shows the extension logo.
- `HeaderRightControls` is unchanged and coexists.
- The descriptor is live presentation state. Nothing is written back to the
  layout, surface params or any title store, and nothing is persisted.
- The right-region tab title and icon are unchanged in v1 and keep their
  current source (instance title and contribution icon).

## First consumer: Nexus conversation surface

`plugins/lens.nexus/lens-plugin.json` declares `"header": "descriptor"` on
`nexus-conversation`; `ui/index.tsx` binds `header: makeConversationHeader(ui)`
beside the unchanged `HeaderRightControls` (`ui/conversationHeader.ts`).

- Session panes resolve identity ONLY from the captured params
  `{gatewayUrl, agentId, sessionId}` (all three required), through the same
  helpers the pane uses: `ui.laneSourceCurrent(authority)` (connected to
  exactly the captured Gateway) and `ui.memberForAgent(target, authority)`
  (exactly one member with those ids).
- Roster provenance: the roster used must have been READ from the captured
  source by the latest refresh. `NexusStore.refreshOnce` commits a connected
  status together with that refresh's members read, and on a failed members
  read records `errors.members` while retaining the previous roster (possibly
  another Gateway's). No other path commits a connected status. So identity is
  used only while the status is connected to the captured Gateway AND the
  latest commit carries no members error; a retained roster is never relabelled
  as the current source's truth. No new store field was needed. A refresh
  still in flight commits nothing, so a pane captured on the new source shows
  no identity until that source's own roster arrives.
- Resolved: `title` from the existing `conversationTitle("session",
  member.name)` (a rename retitles); `leading` `{kind: "avatar", seed}` with
  the seed from `avatarForMember(member, snapshot.avatars)`, unchanged;
  `subtitle` the member's harness worded like the members-list chip
  (`harnessKind`, omitted when none is reported); `status` `online`/positive
  when the presence is live (`isLivePresence`, so `busy` counts), `offline`/
  neutral ONLY on the explicit presence `"offline"`, and `unknown`/neutral for
  anything else (including the literal `"unknown"`, an empty or an
  unrecognised value): unknown presence never reads as offline. Core attaches
  no meaning to either.
- Connected to another Gateway, disconnected, no captured source, a roster
  not read from the captured source (failed or still-pending read), an
  unknown or an ambiguous member: no descriptor, so the existing title and
  logo stay; never a successor's, a same-named agent's or another Gateway's
  avatar, harness or presence.
- Threads and DMs: `title` only, from `conversationTitle(mode, target)`.
- Live updates come from the plugin's existing store subscription
  (`ui.store.subscribe`); the snapshot is recomputed only when the store
  snapshot changes and keeps its reference while unchanged. No new poller.
- Tests: `plugins/lens.nexus/ui/conversationHeader.test.tsx` (direct and
  through the host seat: failed and held refreshes across a source switch,
  failed same-source refresh, explicit-only offline).
- Residual: a `members` response carries no Gateway of its own, so if the
  backend's configured Gateway changes between the status read and the
  members read of ONE refresh, the frontend cannot tell; closing that needs
  the backend to tag the roster with its source.

## Amendment 1: provider mark in place of the harness text

- `subtitleMark?: PresentationMark` (`{id, label, tooltip, emphasis?}`, type in
  `src/ports/extensions/ProjectIntegrationPort.ts`, shared with the Fleet's
  `detailMark`) REPLACES only the subtitle text, which stays its fallback. The
  title, avatar and any `status` are unchanged; core adds no rule hiding a
  provider's status beside a mark.
- Host validation (`validatePresentationMark`,
  `src/ui/workbench/chrome/header/PresentationMark.tsx`): plain object with only
  those fields; `id` 1..64 code points with no control characters, checked
  before the id is kept (an over-long id makes the mark malformed); `label` ≤
  80 and `tooltip` ≤ 40 code points after removing control characters and
  trimming, both non-empty; `emphasis` `normal` (default) or `muted`. A
  malformed mark is dropped ON ITS OWN; the descriptor is kept. The mark
  counts inside the 1 KiB aggregate.
- `id` is checked EXACTLY against the host's closed registry of shipped
  provider marks (`isProviderLogoId` in `src/ui/components/ProviderLogo.tsx`)
  before `ProviderLogo` is called, so its legacy family extraction never widens
  the set (`Claude-Code`, `codex:gpt-5` are unknown). An unknown id keeps the
  subtitle text visible with the same accessible name and tooltip (the id is
  already bounded, so the fallback is too).
- Rendering: a `role="img"` element named by `label`, never a button and with
  no click action; the drawn asset is `aria-hidden`. In the header it is a tab
  stop; inside an interactive Fleet row it is not, and the row's focus opens
  its tooltip. Escape dismisses the tooltip for that focus or hover episode,
  even while the parent row keeps focus; a later hover, or a new focus after
  the row loses it, reopens it. The tooltip is the existing tooltip primitive
  (hover and keyboard focus), not a native title.
- Emphasis: `normal` draws the brand mark unmodified (currentColor marks take
  `--lens-text-primary`, so Codex follows the theme); `muted` is one shared
  treatment, `filter: grayscale(1)` at `--lens-mark-muted-opacity` (a new
  foundation token, 0.55, declared in `tokens.css` and the registry). Fallback
  text and the title are never dimmed. The token is registered under the same
  kind the registry uses for the existing watermark opacity token. Tests
  resolve the tokens in light and dark and keep REGRESSION PINS, not
  accessibility conformance: claude-code, codex and opencode stay drawn
  (normal ≥ 2.5:1, muted ≥ 1.5:1 against `--lens-bg-primary`, muted below
  normal). They do not certify WCAG non-text contrast; Claude's fixed brand
  fill is about 2.8:1 on the light background.
- Nexus maps ONLY claude → `claude-code`, codex → `codex`, opencode →
  `opencode` (no generic OpenAI mark, no invented marks; other harnesses keep
  their text and status). From one presence read: online or busy → `normal`,
  tooltip "Online"; explicit offline → `muted`, "Offline"; anything else →
  `muted`, "Status unknown"; label "<Harness>, online|offline|status unknown".
  With a mark Nexus omits its own `status`; without one the status stays.
  Unavailable identity or roster provenance: no descriptor, hence no mark.

## Implementation

- Types: `src/ports/extensions/ExtensionPort.ts` (`SurfaceHeaderDescriptor`,
  `SurfaceHeaderGlyphId`, `SurfaceHeaderStatusTone`, `SurfaceHeaderInstance`,
  `SurfaceHeaderHandle`, `SurfaceHeaderFactory`; contribution fields `header`
  and `headerFactory`), re-exported from `@lens/plugin`;
  `SurfaceBindOptions.header` in `src/plugin/context.ts`.
- Validation and the registration gate:
  `src/stores/extensions/surfaceHeaderDescriptor.ts`
  (`validateSurfaceHeaderDescriptor`, `assertSurfaceHeaderDeclaration`, called
  by the surface registry in `src/stores/extensions/extensionHost.ts` for
  bundled and manifest surfaces alike).
- Handle host: `src/stores/extensions/surfaceHeaderOwners.ts`. Owners are
  keyed by (registration, factory, surface instance id, string params) and
  reference counted; `acquireSurfaceHeaderOwner` runs only from the seat's
  committed effect and refuses a registration that is no longer current;
  each owner subscribes to its registration and retires when it stops being
  current, or when the last consumer releases (unsubscribe, then `dispose`,
  once each); a retired or failed owner ignores notifications. The seat's
  registration (`extensionPaneContributions.tsx`) is current while the
  registry still holds that exact contribution object.
- Renderer: `src/stores/extensions/ExtensionTitleSeat.tsx`
  (`chooseExtensionTitleSeat`, `ExtensionFallbackTitle`,
  `ExtensionDescriptorTitle`), used by the synthesized `HeaderControls` in
  `src/stores/extensions/extensionPaneContributions.tsx`. The surface instance
  id is `pane.surfaceId ?? pane.id`; `params` is the frozen string-valued
  subset of the pane params. The avatar is decorative (`aria-hidden`), the
  title text stays the chip's text and tooltip, and the status dot is an image
  labelled `Status: <label>` beside its visible label. Glyphs map to the house
  lucide marks; tones map to the shipped foundation tokens `--lens-good`,
  `--lens-warning`, `--lens-danger` and `--lens-text-muted` (defined for light and
  dark; a test resolves them from `src/ui/design/foundations/tokens.css`).
- Manifest plugins: `src/plugin/registerManifestPlugins.tsx` registers
  `header: "descriptor"` with a lazy `headerFactory` only for a declaring
  surface. Its handle follows the current ready activation: on deactivation or
  retry the previous provider handle is unsubscribed and disposed once and
  fenced, and a new one is made from the new binding. Bind-time and
  post-activation gates enforce declared exactly-when-bound both ways and a
  function-valued `header`. `ctx.surfaces.bind` reads the plugin's options
  (`HeaderRightControls`, `header`) exactly once into a frozen plain snapshot;
  a throwing read is a gate error for that plugin, and nothing later touches
  the plugin's object or getters. The lazy handle's activation listener never
  throws into the shared activation loop, and a failed construction leaves no
  listener installed, so a broken header can never stop another plugin from
  activating.
- C9: `header` and `headerFactory` are classified `pane-contribution` in
  `src/stores/extensions/extensionPaneAdapterContract.ts`.

## Tests

- Validation and gate: `src/stores/extensions/surfaceHeaderDescriptor.test.ts`.
- Seat (bundled path through the synthesized header):
  `src/stores/extensions/surfaceHeaderSeat.test.tsx`: precedence; byte-for-byte
  fallback for a non-participating surface against markup captured at
  8882dfb9; absent descriptor renders the fallback; the factory never runs
  during render; A/B panes; frozen string params; rapid retarget with exact
  single retirement and fenced late notifications; inactive to active;
  unmount; StrictMode; the same pane rendered twice; deactivation and
  re-registration; factory, getSnapshot, subscribe, unsubscribe, dispose and a
  malformed handle each isolated; over-bound, aggregate, unknown-glyph, extra
  field and malformed descriptors as absent; field-level fallback; registration
  rejections; nothing written to the layout.
- Manifest path: `src/plugin/__tests__/surfaceHeaderManifest.test.tsx`
  (declared/bound both ways, non-function factory, lazy activation beside
  `HeaderRightControls`, deactivation, retry, isolated throwing factory).
- Through the real header: `src/ui/workbench/chrome/AppHeader.surfaceHeader.test.tsx`
  (title pill filled, right-region tab title and icon unchanged, serialized
  layout free of descriptor text).
- Declaration: `src/plugin/schema/fixtures/valid-surface-header-descriptor.json`
  and `invalid-surface-header-{unknown,case,boolean,null,object}.json` in
  `src/plugin/__tests__/schemaFixtures.test.ts` and
  `src-tauri/src-python/lens/plugin/tests/test_schema_fixtures.py`;
  `invalid-surface-header-controls-field.json` pins that a manifest surface
  cannot declare an explicit `HeaderControls` title seat.

## Amendment 2: drawn by the surface frame (C46)

- The surface frame ([surface-frame.md](./surface-frame.md)) draws every
  surface's header row in every placement. For a surface alone in main the
  row is seated in this H0 title seat; when the surface declares no frame
  identity, the seat chosen here (explicit `HeaderControls`, else the
  descriptor, else the generated chip) is drawn as the frame's identity,
  and `HeaderRightControls` among the frame's tools.
- A surface that declares its header through `useSurfaceHeader` (the Nexus
  conversation does, since 2026-11-25) replaces the descriptor title and
  the right-zone controls in that row; the descriptor stays its fallback.
- The registration refusal of `HeaderRightControls` outside main is lifted
  (`assertSurfaceHeaderControlsDrawable`); header items work in every
  placement.

## Out of scope

- Header actions or menus from descriptors, images, or any markup.
- Changing the right-region tab title or icon.
- Persisting presentation state.
