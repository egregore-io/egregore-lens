# Overlay Host Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored oscar · cara cross-review standing
Tracker row: L7 in `internal/trackers/missing-contracts-hunt.md`
Reference implementation of the pattern: `internal/design/header-contract.md`
Evidence: `internal/msg/liv/contract-enforcement-audit.md` row 6
> **Tracker** · row L7 · stage: **🟦 QUEUED** · spec: oscar · build: oscar (after L2)
> 🟦 gate queued — single-mount authority, hard reject
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — what owns this seam

Promote the EXISTING overlay host from "one way to mount overlays" to "the ONLY
authority for app-global overlays." `OverlayHost` (`OverlayHost.tsx:14`),
`overlayRegistry` (`overlayRegistry.ts:32`), `OverlayRef` (`overlayRef.ts:5`),
and the Escape coordinator (`OverlayHost.tsx:42`) stay as-is and become the
single mount. `ToastHost` + the toast store (`toasts.ts:7`) stay as the parallel
authority for ephemeral toasts (single mount, single dismissal discipline). The
contract adds the AUTHORITY GATE that is missing today: a feature may not
`createPortal` its own modal/dialog at the app-root z-layer; every app-global
overlay mounts through `openOverlay(OverlayRef)` → `OverlayHost`, or through the
toast store → `ToastHost`.

### Waiting agent requests (T-480)

The main workbench seats the waiting-request toast in its single
`ToastHost` viewport. It reads the same volatile offer projection as
Projects Center and has no expiry. Hiding the toast affects presentation
only. The switcher shows one avatar per pending offer, ordered oldest first,
opens on the newest, and advances when its current offer settles. A new
offer can show the toast again. Answer navigation uses the workbench's
navigation provider and opens the corresponding Needs you row.

The toast may answer a command or file-edit offer through its guarded
responder. Other elicitation actions are seated in Needs you. The toast
has no write authority over the request lifetime.

### Phone top banner (T-1322)

On phones the same viewport sits below the title on every screen. It scrolls
within the space above the visible composer. Global offers start collapsed.
Opening a banner pins its request through other arrivals. Settlement returns
the next offer to compact mode. Minimizing preserves an unfinished answer.
Questions and forms may use the Needs you responder inline. Matching composer
controls yield to the same keyed offer. Other session controls project into
this viewport through a portal. Toast expiry and desktop placement stay unchanged.

## 1. The derived record

```ts
/** Authority decision the host makes per open attempt. */
export type OverlayAuthority =
  | { kind: "host"; ref: OverlayRef }                 // registered OverlayRef -> OverlayHost
  | { kind: "toast"; entry: ToastEntry }              // -> ToastHost
  | { kind: "rejected"; reason: "unregistered-kind" | "direct-portal-at-root" };
```

The derived artifact consumers render from is unchanged (`OverlayRef` +
`overlayBand`/`overlayRefKey`). The NEW artifact is the gate's decision: a
direct `createPortal(<ModalDialog>)` at `document.body` resolves to `rejected`
rather than silently rendering.

## 2. Derivation rules

Inputs: the call site (which API opened the overlay) + the target mount node +
the kind.

- `openOverlay(ref)` where `getOverlay(ref.kind) != null` → `host` (ALLOW; the
  registered path).
- Toast push → `toast` (ALLOW; the toast authority).
- Any `createPortal(... , document.body, ...)` (or any node outside a feature's
  own surface tree) rendering a `role="dialog"` / `[data-overlay]` /
  `ModalDialog`/`ConfirmDialog` shell from a feature module → `rejected
  (direct-portal-at-root)`. Feature-local inline popovers inside the feature's
  own subtree are NOT app-global overlays (out of scope).
- `openOverlay(ref)` for an UNREGISTERED kind → `rejected (unregistered-kind)`
  (today OverlayHost only `console.warn`s — `OverlayHost.tsx:88-92`).

### The host-vs-direct split (pinned, not implicit)

- **Host-managed overlays are REGISTERED**: `OverlayRef.kind` → component +
  dismissal, registered once at module init (`register.ts:11-14`,
  `overlayRegistry.ts:32`). The host owns singleton de-dupe (`overlayRefKey`),
  Escape precedence, and backdrop dismissal. Four kinds today.
- **Direct-mount modals are BYPASSES** (today: `TaskListSurface.tsx:304`
  `createPortal(<ModalDialog>)`, `ArchivedChatsPage.tsx:490` `ConfirmDialog`
  rendered inline at root): each renders its own portal, so singleton de-dupe,
  Escape precedence over takeover exits, and backdrop dismissal are each
  re-implemented or dropped. The contract makes app-global modals
  impossible-to-EXPRESS except through the host.

## 3. Invariants (testable statements — each becomes a conformance test)

- **I1 single-mount**: at most one `OverlayHost` and one `ToastHost` exist at the
  app root; a second mount throws at registration (sibling of the surface
  single-renderer invariant #6).
- **I2 host-owns-escape**: Escape dismisses modal overlays first (host-managed
  `OverlayHost` modals — including reference overlays, the Action Board ticket
  pop-up, and the Overview decision pop-up, with a non-dismissible top modal
  blocking fall-through — followed by fallback registered portaled modal dialogs
  via `bindModalEscapeDismissal`, such as the Nexus sign-in dialog, in LIFO
  order), then floating workbench windows
  (`registerFloatingEscapeDismissal` / `bindFloatingEscapeDismissal`, e.g. a floating surface, in LIFO order),
  then active takeover exit, then non-takeover exclusive exit
  (`OverlayHost.tsx:58-92`, `escapeCoordinator.ts`). A direct-mount modal cannot
  install its own Escape listener that pre-empts the coordinator.
  The coordinator's window bubble listener is the FALLBACK: an Escape already
  consumed (`defaultPrevented`) or part of IME composition (`isComposing` /
  `keyCode === 229`) before it reaches the window, such as a feature-local
  popover, editor, or menu dismissing itself (Radix calls `preventDefault` in
  its document capture listener), is left alone. The coordinator returns before
  the overlay lookup, floating dismissal, takeover exit, and region exit, and
  does not stop propagation again. An unconsumed Escape keeps the order above
  exactly, closing at most one surface per key press, including a
  non-dismissible top modal blocking fall-through. No feature-specific listener
  or DOM selector is involved (`escapeCoordinator.ts`, `EscapeCoordinator.test.ts`).
- **I3 host-owns-backdrop**: backdrop dismissal is owned centrally
  (`OverlayHost.tsx:104-110`); no overlay component adds its own backdrop
  handler (already a stated invariant in `OverlayHost.tsx:22-24`; this contract
  makes it a gate).
- **I4 registered-before-open**: `openOverlay(ref)` for a kind with no
  registration is a hard rejection, not a `console.warn` + null render
  (`OverlayHost.tsx:88-92`).
- **I5 no-direct-root-portal**: a feature module rendering a `role="dialog"` /
  `ModalDialog` / `ConfirmDialog` into `document.body` outside `OverlayHost` is
  flagged by the gate (test: scan the portal tree / a lint-style
  `no-direct-overlay-portal` rule).
- **I6 toast-singleton**: toasts route only through `ToastHost`; no feature
  mounts a parallel toast layer.

Hard-error gate location: (a) a `registerOverlay` uniqueness assert + an
"OverlayHost already mounted" assert (registration-time, `conformanceGate.ts`
family); (b) a build/lint guard (`no-direct-overlay-portal`) catching
`createPortal(<*Dialog*>, document.body)` from feature code, with the fix
("register a kind in `overlayRegistry` + `openOverlay`") in the message — same
shape as the gate errors in §6 of the plugin contract.

## 4. Silent-violation mode this kills

The class: **rogue app-global overlays.** A feature renders its own modal portal
at `document.body`; two modals open and their Escape handlers race (or one
swallows Escape so a takeover exit never fires); singleton de-dupe is lost (two
"add task" modals); backdrop dismissal behaves inconsistently; a z-fight layers
one dialog over another's backdrop. The host + registry already exist and
already encode the right behavior — the gap is purely that nothing FORCES
features through them. Today's bypasses: `TaskListSurface.tsx:304`,
`ArchivedChatsPage.tsx:490` (both pre-date the host / were not folded during the
ModalDialog extraction A4).

## 5. Out of scope

- Inline feature-local popovers/menus rendered inside the feature's own subtree
  (not app-global; no z-fight with the root layer).
- Overlay CONTENT/props contract (component props ride `OverlayRenderProps`).
- Toast CONTENT/duration policy (`toasts.ts` keeps its semantics).
- Control-request host (`ControlRequestsHost`, separate authority for
  approval flows — sibling, not folded here).

## Note (2026-11-25): popped-out surfaces wear the surface frame

A popped-out surface (the layout's floating overlay, and the Action Board
ticket pop-up) wears the surface frame ([surface-frame.md](./surface-frame.md))
with close only; closing or Esc puts it back where it came from. The ticket
pop-up still portals its own dialog (the L7 boundary issue recorded in the
surface architecture review is unchanged by this step).

## Theme inheritance across placements (T-1740)

Presentation follows the verified target. A surface owner supplies its semantic
theme attributes through `ThemeScope` and on the existing surface root. A
portalled control applies `useThemeScopeProps()` on its own content root.
React retains the originating scope through portals. Each nested menu, tooltip,
dialog and phone sheet therefore resolves its variables in the correct DOM
subtree. Use owner-defined attributes and stylesheets with named Lens tokens.
Never spread arbitrary persisted attributes, CSS, or commands from a payload.

An independent overlay such as a ticket or decision popup resolves its own
target again inside the host. A reference visit clears the triggering scope
before resolving its object. Missing or ambiguous ownership, a retired runtime,
and unavailable data yield the neutral Lens theme. Neither the focused pane nor
the opener's project is an identity fallback. A theme change must preserve
mounted content, focus, unsent text, avatar identity and the host's existing
input, accessibility, dismissal and navigation rules.

The same target surface renders inside C46 floating windows. Keep shared shell
chrome neutral. Native window creation remains disabled under C46. Any future
native renderer must resolve the verified target through its own authorized
runtime and change events. Do not transmit style strings or share global DOM
variables between windows.
