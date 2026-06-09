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

Surface contributions look like this:

```ts
export interface ExtensionSurfaceContribution {
  id: string;
  label: string;
  description: string;
  mount: "extensions";
  Render: ComponentType;
}
```

Today this is a bundled registry, not a third-party package loader. That keeps
the first extension slices honest while the surface contract settles.

## First Bundled Extension

Action Board is the first installed bundled extension:

- Extension id: `lens.action-board`
- Surface id: `action-board`
- Primary surface: Action Board list/kanban/calendar workspace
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

Use the right panel as a drawer when a surface has a selected item editor or
inspector.

Action Board uses this for Action detail:

```text
Action Board list item click
  -> select action id
  -> lens:activate-surface(action_board_detail)
  -> right side drawer opens
  -> drawer renders detail form
```

The drawer should not render as a tab when the extension owns a single detail
surface. It should feel like a contextual inspector, with the standard drawer
maximize/hide controls in the app header.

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
