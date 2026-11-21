# Surface header descriptor

Status: IN BUILD. The manifest declaration and its gate are implemented in
source; the host seat and the first consumer are not yet.
Owner: workbench header (H0) and the plugin surface plane.
Registry: [00-index.md](./00-index.md) (row C36). Parent seat:
[header-seating.md](./header-seating.md) (H0).

A surface may supply live, declarative presentation for its own header title:
a title, a leading mark, a subtitle and a status. It is rendered THROUGH the
existing H0 header title seat. It is not a second header, not arbitrary
replacement chrome, and the chrome names no surface or plugin.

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

## Tests

- Declaration: `src/plugin/schema/fixtures/valid-surface-header-descriptor.json`
  and `invalid-surface-header-{unknown,case,boolean,null,object}.json` in
  `src/plugin/__tests__/schemaFixtures.test.ts` and
  `src-tauri/src-python/lens/plugin/tests/test_schema_fixtures.py`;
  `invalid-surface-header-controls-field.json` pins that a manifest surface
  cannot declare an explicit `HeaderControls` title seat.

## Out of scope

- Header actions or menus from descriptors, images, or any markup.
- Changing the right-region tab title or icon.
- Persisting presentation state.
