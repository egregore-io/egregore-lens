# Titlebar Contract — standard-contract spec

Status: RATIFIED (liv, 2026-07-04) · authored beatrice
Tracker row: L1 in `internal/trackers/missing-contracts-hunt.md`
Reference implementation of the pattern: `internal/design/header-contract.md`
> **Tracker** · row L1 · stage: **🟩 DONE** · spec: beatrice · build: beatrice
> 🟩 ENFORCED — `buildTitlebarContract` + prop-shape gate; pixel-identical (fa68367)
> Hub: [00-index.md](./00-index.md) · Burn-down: [PROD-READINESS.md](./PROD-READINESS.md)

## 0. Decision — new builder, not an extension of the header contract

`buildTitlebarContract` is a NEW module in `src/ui/workbench/contracts/`.
`buildHeaderContract` stays the app-header content contract; `buildChromeContract`
stays pure geometry. The titlebar contract owns ONLY the native-window titlebar
row: File menu affordances, breadcrumb chips, cwd chip, drag/seamless state, and
native window controls.

Current evidence:
- `WorkbenchShellFrame` derives `activeSurface` from layout state and passes a
  pre-rendered string into `TitleBar` (`src/ui/workbench/chrome/WorkbenchShell.tsx:123-128`,
  `src/ui/workbench/chrome/WorkbenchShell.tsx:178-185`).
- `TitleBar` accepts only `sessionTitle`, so the titlebar consumer cannot know
  whether that string came from a chat session or a surface (`src/ui/workbench/chrome/TitleBar.tsx:28-36`).
- `TitleBar` then renders that string as the primary chip (`src/ui/workbench/chrome/TitleBar.tsx:162-174`).
- The current helper fixed one historical bug by deriving surface labels outside
  `TitleBar`, but it is still an ad-hoc helper, not a full contract
  (`src/ui/workbench/chrome/titleBarChip.ts:13-25`).

## 1. The derived record

```ts
export type TitlebarPrimaryChip =
  | {
      kind: "session";
      label: string;
      cycle: number | null;
      action: { kind: "open-context-explorer"; disabled: boolean; reason?: string };
    }
  | {
      kind: "surface";
      label: string;
      surfaceId: string;
      contributionId: string | null;
      labelSource: "surface-title" | "contribution-title" | "pretty-kind";
      action: { kind: "open-context-explorer"; disabled: boolean; reason?: string };
    };

export type TitlebarFileMenuItem =
  | { kind: "context-explorer"; enabled: boolean; reason?: string }
  | { kind: "context-explorer-window"; enabled: boolean; reason?: string }
  | { kind: "logs"; enabled: true }
  | {
      kind: "rail-toggle";
      targetOpen: boolean;
      label: "Show sidebar" | "Hide sidebar";
      disabled?: boolean;
    };

export type TitlebarBreadcrumb =
  | { kind: "profile"; label: string }
  | TitlebarPrimaryChip
  | { kind: "cwd"; label: string; title: string };

export type TitlebarContract = {
  dragRegion: {
    enabled: true;
    seamless: boolean;
  };
  fileMenu: {
    items: readonly TitlebarFileMenuItem[];
  };
  breadcrumbs: {
    profile: { label: string } | null;
    primary: TitlebarPrimaryChip;
    cwd: { label: string; title: string } | null;
  };
  windowControls: readonly ["minimize", "maximize", "close"];
};
```

`TitleBar` derives this record ONCE through `buildTitlebarContract` and renders
ONLY from it. `TitleBar` may receive command callbacks for the actions named by
the contract, but it must not read layout/session/window state to decide what
the row means.

## 2. Derivation rules

Inputs: `layout.state`, the active `SurfaceInstance`, the active surface's
registered `PaneContribution` if resolvable, session title/cycle, active profile
name, cwd, right/left region open state, and the current app-pane status.

- `dragRegion.seamless`: true when left and right regions are both closed,
  matching today's visual seam rule (`src/ui/workbench/chrome/TitleBar.tsx:61-77`).
- `fileMenu.items` order is fixed:
  1. `context-explorer`
  2. `context-explorer-window`
  3. `logs`
  4. `rail-toggle`
- `context-explorer` and `context-explorer-window` are disabled when the active
  pane contribution is an app-page contribution, matching today's guard
  (`src/ui/workbench/chrome/TitleBar.tsx:72-84`).
- `logs` always opens the bottom dock logs surface with the exact open input
  used today (`src/ui/workbench/chrome/TitleBar.tsx:98-105`).
- `rail-toggle.targetOpen`: true when the left rail is currently collapsed to the 46px icon spine or closed; false when expanded (`src/ui/workbench/chrome/TitleBar.tsx:58-75`). Collapsing via File menu, header toggle, or `Cmd/Ctrl+B` transitions the Projects rail to the visible `46px` spine (never hiding it completely), and restoring returns to `expanded`. When an active view locks or exclusively claims the left rail (Settings / Coding Mode takeover), `leftLocked` sets `rail-toggle.disabled = true` and `TitleBar`, `AppHeader`, and `useRailShellHotkey` refuse the toggle without mutating the shared Projects rail shell preference.
- `breadcrumbs.profile`: present only when `activeProfileName` is non-empty.
- `breadcrumbs.cwd`: present only when cwd is non-empty; label is shortened with
  the existing home-dir shortening rule (`src/ui/workbench/chrome/TitleBar.tsx:175-181`,
  `src/ui/workbench/chrome/TitleBar.tsx:257-260`).
- `breadcrumbs.primary` fallback order:
  1. no active surface, or active surface kind is `"chat"` ⇒ `kind:"session"`,
     label = trimmed session title or `"New conversation"`;
  2. non-chat active surface with non-empty `surface.title` ⇒ `kind:"surface"`,
     `labelSource:"surface-title"`;
  3. non-chat active surface with registered contribution title ⇒
     `labelSource:"contribution-title"`;
  4. otherwise pretty-print `surface.kind` ⇒ `labelSource:"pretty-kind"`.

### The instance-vs-contribution split

- **Label TEXT is instance/session state.** Dynamic surface titles, including
  the Nexus RP-4 thread title flow, update the titlebar through
  `SurfaceInstance.title`; chat surfaces use the active session title.
- **Fallback identity is registered contribution state.** If a non-chat surface
  lacks an instance title, the registered contribution title is the fallback.
- **Actions are contract names, not inline consumer decisions.** The row may
  execute callbacks, but render-time code cannot decide that a non-chat surface
  should display a stale session label.

## 3. Invariants

- **I1 active-surface identity:** when the active surface is non-chat, the
  primary chip label is never derived from `sessionTitle`.
- **I2 chat fallback:** no active surface or an active chat surface derives the
  session label, with `"New conversation"` as the only empty fallback. Existing
  helper tests cover the current behavior (`src/ui/workbench/chrome/titleBarChip.test.ts:17-39`).
- **I3 title precedence:** non-chat labels use `surface.title` before
  `contribution.title`, and `pretty-kind` only when both are empty. Existing
  helper tests cover surface-title and kind fallback
  (`src/ui/workbench/chrome/titleBarChip.test.ts:41-75`); the new contract test
  must add the contribution-title case.
- **I4 app-page disables context explorer:** app-pane titlebar menu entries for
  Context Explorer and Context Explorer Window are disabled, but Logs remains
  enabled.
- **I5 fixed file-menu order:** File menu renders the four contract items in the
  order named above; no feature inserts menu rows outside the contract.
- **I6 fixed window-control order:** window controls render minimize → maximize
  → close, matching today's DOM order (`src/ui/workbench/chrome/TitleBar.tsx:187-197`).
- **I7 render consumer discipline:** `TitleBar` consumes `TitlebarContract`; it
  must not accept raw `sessionTitle` or `activeSurface` props. This is a
  compile-time prop-shape gate plus a structural render test.

Hard-error gate: no registration-time hard gate is needed because L1 introduces
no new contribution field. Enforcement is builder tests plus the `TitleBar`
prop-shape change. Any future contribution field for titlebar seating must get
a conformanceGate registration assert before it is renderable.

## 4. Silent-violation mode this kills

Historical bug: the OS titlebar chip showed a stale chat/session label on
non-chat extension surfaces because `WorkbenchShell` passed session state into
`TitleBar` without a derived contract. The helper fixed the known symptom, but
new surfaces can still regress by passing another raw string. L1 makes the
identity rule explicit: the chip reflects the active surface unless the active
surface is chat.

## 5. Out of scope

- Visual redesign of the titlebar.
- Changing native window command transport.
- Moving AppHeader title/right-zone seating; that is `HeaderContract`.
- Introducing titlebar extension seats. This spec only formalizes today's row.
