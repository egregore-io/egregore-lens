# Extensions

Extensions are Lens surfaces over real workspace or runtime state. They are how
Lens can become an operational layer without turning every product idea into a
core shell feature.

The model is intentionally close to Obsidian's plugin shape at the product
level: extensions can add views, commands, settings, and workspace affordances
while inheriting the host app's theme and component language.

## Principles

- Extensions must not create a second agent runtime.
- Extension state may be Lens-owned, but any execution must cross explicit
  Egregore boundaries such as session runners, agents, workflows, scaffolds, or
  runtime events.
- Extension UI should use Lens shell chrome where appropriate: left rail,
  app header, right drawer, bottom dock, and shared components.
- Extension surfaces should stay hidden under Extensions by default. Users can
  pin useful extension entries into the main rail later.
- Extension-generated state should be persisted before it receives real product
  affordances.

## Current Shape

Bundled extensions are declared in `src/ui/extensions/bundled.ts` and
registered through the extension host in `src/stores/extensions`.

```ts
export interface BundledExtension {
  id: string;
  name: string;
  description: string;
  status: "installed" | "planned";
  Icon: ComponentType<{ className?: string }>;
  surfaces: ExtensionSurfaceContribution[];
  sources?: Array<{
    id: string;
    label: string;
    status: "manual-link" | "planned-sync";
  }>;
}
```

A bundled extension registers its surfaces, rails, and widgets through the host
in its `register` function (see `src/ui/extensions/*/register.ts`):

```ts
export function registerActionBoardExtension(host: ExtensionHost) {
  host.surfaces.register({
    id: "action-board",
    label: "Action Board",
    description: "List, Kanban, and Calendar views over action items.",
    preferredSlot: "main",       // main | left | right | bottom
    preferredChrome: "main",     // main | inspector | rail | dock | floating
    Render: ActionBoardSurface,
  });
  host.rail.register({ id: "action-board-rail", label: "Action Board",
    surfaceId: "action-board", Render: ActionBoardRail });
}
```

The full surface-contribution shape (`src/ports/extensions/ExtensionPort.ts`):

```ts
export type ExtensionSurfaceContribution = {
  id: string;
  label: string;
  description: string;
  preferredSlot: WorkbenchSlotId;     // where it wants to live
  preferredChrome: SlotChrome;        // how its frame renders
  listed?: boolean;                   // false = opened programmatically, hidden from launchers
  regionClaim?: "shared" | "exclusive"; // tenancy: tab vs own-the-region
  companionOf?: string;               // lifetime: sibling surface id it lives beside
  HeaderControls?: ComponentType<ExtensionHeaderControlsProps>;
  Render: ComponentType<ExtensionSurfaceRenderProps>;
};
```

Today this is a bundled registry, not a third-party package loader. That keeps
the first extension slices honest while the contract layer settles.

## Composition Contracts

Lens windows compose through explicit contracts (see
[Window Composition Contracts plan](../internal/plans/lens-window-composition-contracts/00-index.md)).
For extension authors the rule is: **declare intent at registration, consume
scoped capabilities at render, never reach into the layout store or runtime.**

Two composition primitives are real today and declarable on every surface:

- **`regionClaim`** — region tenancy. `"shared"` (default) joins the region's
  tab stack; `"exclusive"` owns the whole region. The chrome honors it: an
  exclusive surface shows no tab/split controls.
- **`companionOf`** — lifetime. A companion surface only exists while its owner
  surface is shown in the main region; it closes the moment the owner leaves.
  Opening a companion without its owner is a no-op. Use it for detail/inspector
  panels that must never appear on their own.

Open a companion (or any surface) with `useOpenExtensionSurface()`:

```ts
const open = useOpenExtensionSurface();
open("lens.action-board", "action-board-detail"); // claim + companion ride the registration
```

Render props now carry contracts. New extension code should treat `pane`,
`activePane`, and project-shaped rail props as compatibility fields only.

```ts
export type ExtensionSurfaceRenderProps = {
  extension: RegisteredExtension;
  surface: ExtensionSurfaceContribution;
  contract: SurfaceContract;
  chat: ChatContract | null;
  pane: WorkbenchPane;       // compatibility
  updateParams(params: PaneParams): void; // compatibility fallback
};

export type ExtensionRailRenderProps = {
  extension: RegisteredExtension;
  contribution: ExtensionRailContribution;
  contract: RailContract;
  activePane: WorkbenchPane; // compatibility
};
```

Surface renderers should read route state from `contract.params`, identity from
`contract.identity`, claim/lifetime policy from `contract.tenancy`,
scaffold/runtime relationships from `contract.associations` and
`contract.capabilities`, and header-safe geometry from `contract.chrome`.
Update route state through `contract.actions.updateParams()` when the layout
capability is available; keep `updateParams()` only as the migration fallback.

Rails should read composition from `contract.composition`. Project-aware rails
must use `contract.capabilities.project`:

```ts
const projectCapability = contract.capabilities.project.available
  ? contract.capabilities.project
  : null;

const projects = projectCapability?.projects ?? [];
projectCapability?.createProject?.();
projectCapability?.newChatInProject?.(projects[0] ?? null);
```

Opening another extension surface from a rail should go through
`contract.capabilities.layout.openSurface()` when available:

```ts
contract.capabilities.layout.available &&
  contract.capabilities.layout.openSurface({
    kind: "extension",
    extensionId: extension.id,
    extensionSurfaceId: "action-board",
    regionAffinity: "main",
    placement: "tab",
    params: { filter: "today", view: "list" },
  });
```

### Header title presentation (C36)

A main surface may supply live header presentation instead of only a static
title: a title, a leading glyph or identicon avatar, a subtitle and a status.
Declare it, then bind an instance-bound factory:

```jsonc
// lens-plugin.json, contributes.surfaces[]
{ "id": "conversation", "slot": "main", "headerInset": "under", "header": "descriptor" }
```

```ts
ctx.surfaces.bind("conversation", Conversation, {
  header: (instance) => ({            // once per pane instance + params generation
    getSnapshot: () => descriptorFor(instance.params),   // stable until it changes
    subscribe: (listener) => store.subscribe(listener),
    dispose: () => {},                // optional
  }),
});
```

Bundled contributions use `header: "descriptor"` plus `headerFactory`. The
host renders the descriptor through the generated header chip (an explicit
`HeaderControls` still wins and cannot be combined with it), bounds every field
(title 120, subtitle 80, status label 40, seed 256, 1 KiB total), drops
anything malformed, and falls back to the instance title and logo. Draw-only
presentation: no markup, images or handlers, and nothing is persisted. Avatars
use the kernel identicon from `@lens/plugin`; the seed is yours to derive. See
`docs/contracts/surface-header-descriptor.md`.

The first consumer is the Nexus conversation surface: the agent's current name,
identicon, harness and presence, resolved only from the pane's captured
`{gatewayUrl, agentId, sessionId}`; threads and DMs show their title only, and a
pane linked on another Gateway keeps its plain title.

Command, modal, toast, and dock contribution types also expose scoped contract
fields. Their active host paths are still compatibility-oriented until those
affordances are rendered by extension hosts rather than merely registered.

## First Bundled Extension

Action Board is the first installed bundled extension:

- Extension id: `lens.action-board`
- Surface id: `action-board`
- Primary surface: Action Board list/kanban/calendar/projects workspace
- Side drawer: Action detail
- Assistant: Action Board aided capture
- Current connected source: Linear manual links
- Planned connected source: TickTick sync

See:

- [Action Board Extension Plan](action-board-extension-plan.md)
- [Action Board Assistant](action-board-assistant.md)

## Surface Layout

An extension surface opens through the app-page route:

```ts
openPage("extension-surface", {
  kind: "extension-surface",
  extensionId: "lens.action-board",
  surfaceId: "action-board",
  params: {
    filter: "all",
    view: "list"
  }
});
```

The app shell still owns the durable chrome:

- Left rail remains available.
- App header remains available.
- Right side panel can become an extension drawer.
- Bottom dock remains a shell concern unless a specific extension mode says
  otherwise.

Do not put extension-local navigation into the marketplace/profile pill group.
If an extension needs surface-local controls, expose them through app header
controls or inside the surface itself depending on whether they are shell chrome
or content controls.

## Right Drawer Pattern

Use the right region as a drawer when a surface has a selected-item editor or
inspector. Express it as a **companion surface with an exclusive claim** — the
contract makes it impossible for the drawer to appear without its owner or to
render as a tab.

Action Board's detail registers as a companion of the board:

```ts
host.surfaces.register({
  id: "action-board-detail",
  label: "Action",
  description: "Detail editor for the selected action item.",
  listed: false,                 // opened programmatically, not from launchers
  preferredSlot: "right",
  preferredChrome: "inspector",
  regionClaim: "exclusive",      // owns the right region — no tab, no split chrome
  companionOf: "action-board",   // closes when the board leaves main
  Render: ActionBoardDetailSurface,
});
```

```text
Action Board list item click
  -> write selected action id
  -> open("lens.action-board", "action-board-detail")
  -> exclusive claim takes the right region; companion binds to the board
  -> drawer renders the detail form, with the standard maximize/hide controls
```

Because the detail is `companionOf` the board, leaving the board (or covering it
with another main tab) closes the drawer automatically — you never wire teardown
by hand.

## Left Rail Contributions

Extension entries should start under the Extensions rail group. Pinned entries
can be promoted below core items such as Profiles and Agents when extension
layout state exists.

Action Board currently contributes an extension rail panel while active:

- All
- Today
- Next 7 Days
- Inbox
- Projects from real Lens projects
- Filters
- Tags
- Linear link entry

Project entries should point at actual Lens projects, not local ad hoc lists.
Freeform labels are tags or metadata, not project navigation.

## Shared Components

Extensions may use existing Lens components when they need native app behavior.

Examples:

- `ExtensionAssistantComposer` from `src/ui/extensions/chat.tsx` for aided
  extension chatbars with history.
- `ComposerInput` for lower-level chat-shaped capture when the extension owns
  all surrounding chrome.
- `Button`, `Input`, dropdowns, tabs, and shell form controls.
- App header controls for surface-level search/view switching.
- Side drawer surfaces for item inspectors.

Shared components should be used as components, not copied. If an extension
needs a variation, add a small prop to the shared component when the behavior is
generically useful.

## Extension Chat Components

Extensions that need a small assistant/chatbar should import the extension
wrapper rather than reaching directly into chat internals:

```tsx
import { ExtensionAssistantComposer } from "@/ui/extensions/chat";

<ExtensionAssistantComposer
  disabled={running}
  error={error}
  messages={assistantMessages}
  onRefreshHistory={refreshAssistantHistory}
  onSubmit={runAssistant}
  placeholder="Ask this extension..."
  renderMessageContent={renderAssistantMessage}
  sessionId={assistantSessionId}
  submitLabel="Create items"
/>
```

If the surface receives a `ChatContract`, pass it directly instead of adapting
chat internals:

```tsx
<ExtensionAssistantComposer chat={chat} submitLabel="Send" />
```

`ChatContract` gives the assistant a stable core identity, transcript,
composer, and lifecycle shape. Optional chat add-ons are explicit
`Capability<T>` entries, so unavailable profile/history/tool controls stay
visible to code as `available: false` rather than disappearing from the type.
Profile add-ons may declare `preferredProviders` to seat relevant live provider
groups first in the shared model picker; extensions never copy or own the model
catalog.

This wrapper gives extensions:

- the real Lens composer controls and model chrome,
- a built-in assistant history popover,
- standard error rendering,
- a single import path for extension authors,
- a place to evolve extension-chat behavior without every extension copying
  Action Board.

Use `historyAttribute` when an extension has click-outside dismissal logic and
needs to treat the history popover as part of the active composer:

```tsx
<ExtensionAssistantComposer
  historyAttribute="data-my-extension-assistant-history"
  ...
/>
```

For full chat surfaces, extensions should still route through Lens sessions and
workspace surfaces. The extension assistant component is for compact,
task-shaped assistant entrypoints, not a second chat runtime.

## Versioned Project Integrations

Projects is the reference consumer for cross-plugin capabilities. It renders a
useful core surface on its own, then resolves two official versioned contracts
for its full command-center view:

- `lens.action-board` provides `lens.project-action-board@1`;
- `lens.nexus` provides `lens.project-nexus@1`.

The declaration is neutral manifest data:

```json
{
  "contributes": {
    "projectIntegrations": [
      {
        "id": "nexus",
        "contract": "lens.project-nexus",
        "version": 1,
        "title": "Agents and threads",
        "goToLabel": "Open"
      }
    ]
  }
}
```

Plugin code binds behavior during activation:

```tsx
ctx.projectIntegrations.bind("nexus", {
  Render: ProjectThreads,
  // selectedId is a runtime link id here. The host only calls open for a link
  // of projectId and passes the project's current links.
  open: ({ projectId, selectedId, runtimeLinks = [] }) => {
    const link = runtimeLinks.find((item) => item.id === selectedId);
    return {
      extensionId: "lens.nexus",
      surfaceId: "nexus-conversation",
      params: {
        mode: "thread",
        projectId,
        ...(link ? { target: link.target_id } : {}),
      },
    };
  },
});
```

The `open` input is `{ projectId, selectedId, runtimeLinks? }`. Each Projects
slot defines what `selectedId` means. For Action Board it is an item id, and
the host passes it through unchanged. For Nexus it is a runtime link id: the
host disables Go-to unless that id is a link of the rendered project. When the
provider is not ready, Projects opens the provider's first surface with
`projectId` only and never forwards `selectedId` as a target. The provider
still checks a link's `source` against its own current source before opening
it.

### Writing runtime links

An integration that links its own targets to a project declares the kinds it
writes in its manifest entry:

```json
{
  "id": "nexus",
  "contract": "lens.project-nexus",
  "version": 1,
  "title": "Agents and threads",
  "goToLabel": "Open",
  "runtimeLinks": { "write": ["nexus-agent", "nexus-thread"] }
}
```

Only then does its `Render` receive `runtimeLinkActions`:

```tsx
const result = await props.runtimeLinkActions?.add({
  kind: "nexus-thread",
  source: gatewayUrl, // stored verbatim; a locator, never a credential
  targetId: thread.name,
});
if (result?.status === "committed") {
  // result.receipt: {id, kind, source, targetId, role, createdAt, updatedAt}
} else if (result?.code === "retired" && result.committed) {
  // written, but this project view or activation is gone: do not apply
}
await props.runtimeLinkActions?.remove({ id: link.id });
```

The host captures the rendered project and stamps each write with the plugin
id and integration id from its registry. This stamp records ownership, not an
installation identity or an authorization. A plugin cannot supply a project,
an owner or extra kinds, and `bind()` cannot declare the capability. `remove`
only matches links that this integration wrote in this project; any other link
id returns `not_found`. Results are a committed receipt or a typed refusal
(`kind_not_declared`, `invalid`, `owner_conflict`, `not_found`, `retired`,
`unavailable`, `unknown`). A callback kept past a project switch, plugin retry
or deactivation returns `retired`, with `committed` true only if the write
landed. After a write the host refreshes the project, and the provider sees the
change through `runtimeLinks`. Legacy links without a source or owner are
passed through for display as unresolved, and the provider cannot remove them.
See
[project-runtime-link-port.md](./contracts/project-runtime-link-port.md).

#### The Nexus provider

`lens.nexus` declares `nexus-agent` and `nexus-thread`. Its panel has a
**Link agent** picker over the agents its store already shows for the
connected Gateway. Only members that carry a durable Gateway `agentId` are
offered. Linking writes `{kind: "nexus-agent", source: status.gatewayUrl,
targetId: agentId, metadata: {label: name}}`. The source is the exact string
the store reports. Before calling `add`, the panel checks that raw string: it
must not be empty, contain control characters or whitespace, exceed 512
characters, or carry userinfo, a query or a fragment, and it must be an
http(s) URL with a local Gateway host. It never rewrites the string into a
different one.

A linked agent resolves only on the same source and only by an exact
`agentId` in the current roster. It shows the member's current name and
presence. If the source differs, Nexus is not connected, the agent is missing
or the match is ambiguous, the row reads unavailable. It is never matched to a
member with the same name. A null source reads "Unresolved source — relink
required", with no open and no remove. Unlink appears only on links this
integration stamped. Links written through the trusted Projects path are
listed as "Linked outside this panel". Every refusal is shown, and none is
retried.

Selection is a link id. `open` reads the link from the `runtimeLinks` passed
to it. For an agent link it captures the matching member's current session
and returns `nexus-conversation` with `{mode: "session", target: <current
name>, agentId, sessionId, gatewayUrl, projectId}`. That pane stays on the
captured Gateway: every request carries it, and while a different Gateway is
connected the pane shows that it is linked elsewhere instead of loading.
A thread link (`{kind: "nexus-thread", source, targetId: <exact name>,
metadata: {label: name}}`, from the **Link thread** picker over the store's
threads) resolves only on its own Gateway, to the one thread of that exact
name, and opens as its own right-panel tab (`nexus-side-chat`, `{mode:
"thread", target, gatewayUrl, projectId}`) whose history and posts carry the
captured Gateway to the source-fenced thread routes. A renamed thread needs a
relink. In every other case `open` returns the Nexus home (`nexus`,
`{projectId}`). It never opens a substitute, and opening never launches,
revives, attaches a terminal or sends.

#### Linked members in the project Fleet

An integration can project some of its link kinds into the project's Fleet.
It declares them in the manifest. The host must know them even while the
plugin is not active:

```json
{ "id": "nexus", "...": "...",
  "fleet": { "kinds": ["nexus-agent"], "label": "Nexus agent" } }
```

Then the plugin binds a read-only source over its existing store:

```tsx
ctx.projectIntegrations.bind("nexus", {
  Render, open,
  fleet: {
    // The host passes this project's links of the declared kinds.
    getSnapshot: (links) => links.map((link) => ({
      linkId: link.id, label: currentName(link), state: "online", // | "offline" | "unavailable" | "unresolved"
    })),
    subscribe: store.subscribe,
    refresh: async (links) => { await store.refresh(); return rowsFor(links); },
  },
});
```

The Fleet (the project rail and the dashboard Fleet widget) lists these
members after the native sessions. They never count as running. Clicking one
calls the integration's `open` with its link id. The host ignores rows for
link ids that are not this project's links of a declared kind. It shows a
null-source link as unresolved. When the provider cannot answer, it lists the
links from their stored `metadata.label` as "<plugin name> unavailable".

Projects resolves through the host. It never imports Action Board or Nexus
stores, routes, or backend adapters. Resolution is explicit: missing, disabled,
activating, incompatible, error, or ready. The bento keeps working in reduced
states, and only shows Install/Enable/Update/Retry when the lifecycle layer
provides a real action.

Identity and contract compatibility are separate gates. A third-party plugin
may copy this pattern and build its own interoperating plugin suite, but it
cannot impersonate `lens.action-board` or `lens.nexus` inside the official
Projects plugin. Official Projects accepts those contracts only from their
official plugin ids and expected contract versions.

The provider owns its data, live subscription, mutation behavior, and target
surface. Projects owns the bento frame, one-expanded-at-a-time state, and the
separate Go-to affordance. Expanding inline never navigates; Go-to always routes
through canonical workbench navigation.

The Sessions rail is not a project integration. It remains core workbench UI.
Projects only supplies scope and optional provenance decoration: aggregate
Projects shows the five most recently active project sessions, while a selected
project shows all of its sessions with running sessions first.

## Structured Assistant Pattern

Extensions can expose aided UI through real Lens agents.

The current pattern is:

```text
extension composer
  -> ensure assistant profile
  -> ensure saved assistant agent
  -> create or continue an assistant session
  -> wait for turn_complete
  -> validate JSON output
  -> apply through extension store commands
```

The assistant proposes patches. The extension owns validation, persistence, and
side effects.

See [Action Board Assistant](action-board-assistant.md) for the concrete
contract.

### Browser Preview Fallback

The Vite browser preview at `http://127.0.0.1:*` does not always have the
Tauri/Electron backend bridge. Extension code that needs backend behavior should
check the runtime contract:

```ts
import { getLensRuntime } from "@/runtime";

if (!getLensRuntime().capabilities.supportsBackendBridge) {
  // Keep the prototype usable with local/mock behavior.
}
```

Desktop Lens should use the real backend path. Browser fallback exists so the
surface remains inspectable while developing UI, not because mock state is
runtime truth.

## Theming

Extensions should absorb the host theme by default:

- Use CSS variables already exposed by Lens, such as background, foreground,
  card, border, muted, accent, primary, ring, and destructive tokens.
- Use shared UI components where possible.
- Avoid hard-coding large palettes unless a specific domain surface needs
  semantic color.
- Do not make extension content look like a separate website inside Lens.

Future third-party extensions should receive a stable theme contract instead of
depending on arbitrary internal class names.

## Extension Types

The user-facing category is separate from implementation mechanics.

Likely categories:

- Surface extensions: boards, notebooks, design tools, artifact viewers.
- Scaffold extensions: new context components that render into Egregore.
- Tool extensions: callable operations exposed to agents.
- Skill or workflow extensions: packaged agent/workflow capabilities.
- Connector extensions: sync with external systems such as Linear, TickTick,
  calendars, tasks, email, or notes.

Some extensions may combine several categories. For example, Action Board is a
surface extension now, and later becomes a connector plus execution bridge.

## What Belongs Where

Use this split:

```text
Extension UI and product state       -> Lens
Extension persistence and settings   -> Lens
Agent/session/workflow execution     -> Egregore boundary
Scaffold context contribution        -> Egregore scaffold primitive
Runtime event truth                  -> Egregore events / PACT
External sync metadata               -> Lens connector state
```

If headless Egregore must understand the behavior, the primitive probably
belongs in `../egregore-v2`. If the behavior is how a human sees, arranges, or
steers the workspace, it probably belongs in Lens.

## Near-Term Work

The next extension-system slices should be:

1. Persist extension pin/layout state.
2. Promote Action Board from active rail special-case to extension contribution.
3. Move Action Board state from browser localStorage into a real Lens store.
4. Add extension settings shape.
5. Factor the structured assistant run/session lifecycle into a reusable helper.
6. Define a formal theme token/component contract for extensions.
7. Define connector state and sync event contracts for Linear and TickTick.
