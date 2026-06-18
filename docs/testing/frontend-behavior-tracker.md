# Frontend Behavior Tracker

> **Status: IN PROGRESS.** Discovery surfaced the elements; the tables are NOT all populated yet. Only **Workbench / layout** below is filled in (as the format sample). See the gate.

> **Purpose:** every user-interactable element → its expected behavior → the Playwright test that guards it.
> **Workflow:** discover (done) → populate each area table → **AUDIT** each table → write tests. New rule: every new FE element/change ships a Playwright test.
> **GATE:** an area's `FE` rows do not become the Playwright backlog until that area's table is **populated AND audited**. "Discovery done" ≠ "every element tracked."

## Foundational constraint — `/` is NOT backend-free

`src/app/App.tsx` mounts `createTauriPythonRuntime()` for the default `/` route; startup effects touch backend-backed session/profile paths. So "frontend-only Playwright against Vite" needs a **test-runtime harness**, not the raw `/` route. The pattern already exists: `?tiling-smoke=1` / `?aux-lane-smoke=1` mount `createTestRuntime()`. Until that harness exists, `FE` rows are **not yet runnable** — see infra prereqs.

## Conventions

- **`FE`** = drivable under the **test-runtime harness** (backend-free), with isolated data. NOT the raw `/` route.
- **`BE`** = needs the real Python backend (parked; later via a deeper test runtime or recorded fixtures).
- **`CHAT`** = needs the chat simulator (replay fake AG-UI conversations); must target `LensChatHistory`. Deferred.
- **`OFF-PATH`** = component exists but is **not mounted on the `/` shell**; needs its own route/harness before it can be tested.
- **`DEAD`** = component has **no importers** (not mounted anywhere) — exclude; candidate for deletion, not for a test.

### Selector policy (decided 2026-06-18): add `data-testid` as we go
- Naming: `data-testid="<area>-<thing>"`, kebab-case.
- **Scope, don't globally repeat.** Action testids like `tile-close` recur in every pane, so they must be **scoped under a container that carries a stable instance id** (`data-surface-id` / `data-pane-id`); the test locates `[data-pane-id="X"] [data-testid="tile-close"]`. Do **not** mint per-instance testids like `tile-close-${paneId}` when the id is a runtime UUID.
- **Runtime ids are derived, not hardcoded.** When a row needs a specific pane/surface, read its id from the DOM/state in the test; never assume a fixed UUID.
- Shared components (e.g. `SplitHandle`) take a **testid prop threaded from each call site** so region/tile/rail handles are distinguishable.

### Assertion surface (corrected to the implementation)
- `window.__lensInteractions` — but `installInteractionLogging()` is **not wired at boot yet** (prereq).
- The `components/changed` entry payload is `{ added, removed, present }` **arrays of strings**, where each string is `surface:<id>(<kind>)<*active>` — or `surface:?(<kind>)` when there's no stable id. It is **not** `+surface/-surface`.
- **Limitation:** tiled surfaces (`TileFrame`) currently emit only `data-surface-kind`, so `present()` yields `surface:?(<kind>)` and **cannot distinguish two same-kind panes or prove focus.** → either add `data-surface-id` + `data-surface-active` to surfaces (prereq), or assert via **scoped testids + committed layout state** (e.g. surface count / split ratios), not `present()` alone.
- **Drag/resize** rows need **geometry or committed-state** assertions (e.g. pane width ratio before/after a `resizeSplit`), never "a pointer event was logged" — `SplitHandle` commits on pointer-release.

- **Status:** ⬜ not started · 🧪 test written · ✅ passing.
- **Audit:** review/repair the **Expected** column; flag anything mislabeled FE/BE/OFF-PATH/DEAD.

## Infra prerequisites (before any test runs)

- [ ] **Create the Playwright spec tree.** There is **no `tests/` directory** in this checkout and **zero `.spec.ts`** — `playwright.config.ts` points at a non-existent `tests/smoke`. Build the spec tree (and a real config/project) from scratch.
- [ ] **Build the test-runtime app harness.** A route (e.g. `?app-test=1`) that mounts the real `WorkbenchShell` under `createTestRuntime()` with seeded, isolated data — because `/` mounts `createTauriPythonRuntime()`. `localStorage` reset is necessary but **not sufficient**. The existing test runtime likely needs extending to cover the surfaces under test.
- [ ] **Wire `installInteractionLogging()` at boot** in `src/app/main.tsx` (defined but never called → recorder dormant).
- [ ] **Add `data-surface-id` + `data-surface-active`** to tiled surfaces so `present()` can distinguish panes/focus (today only `data-surface-kind` exists).
- [ ] **Helpers:** `readInteractions(page)` → `window.__lensInteractions.recent(60)`; `presentSurfaces(page)` → `window.__lensInteractions.present()` (returns the `surface:<id>(<kind>)` strings above).

---

## Workbench / layout  *(SAMPLE — populated; audit this)*

### Tiling — `TileFrame.tsx`, `SplitHandle.tsx`, `TiledLayout.tsx`
*Scope note: these live under the tiled surface; add `data-surface-id` to the frame so actions can be located per-pane. Drag rows assert geometry, not logs.*
| testid (scoped) | element | interaction | expected outcome (assertion) | layer | status |
|---|---|---|---|---|---|
| `tile-frame` (container has `data-surface-id`) | tile body | click | that surface becomes active (`data-surface-active` set) | FE | ⬜ |
| `tile-split-right` | Split right | click | surface count +1; a new column appears | FE | ⬜ |
| `tile-split-down` | Split down | click | surface count +1; a new row appears | FE | ⬜ |
| `tile-maximize` | Maximize | click | surface fills region (maximized layout state) | FE | ⬜ |
| `tile-restore` | Restore | click | maximized state cleared | FE | ⬜ |
| `tile-detach` | Detach to floating | click | a `FloatingSurfaceLayer` overlay appears | FE | ⬜ |
| `tile-close` | Close surface | click | surface count −1 | FE | ⬜ |
| `tile-open-window` | Open in new window | click | native OS window | BE | ⬜ |
| `split-handle` (threaded id per call site) | resize handle | drag | adjacent pane **ratio changes** (assert width before/after) | FE | ⬜ |
| `region-handle-left` | rail/main divider | drag | left region width changes (assert px/ratio) | FE | ⬜ |
| `region-handle-right` | main/side divider | drag | right region width changes | FE | ⬜ |
| `region-handle-bottom` | content/dock divider | drag | bottom dock height changes | FE | ⬜ |

### Rail — `RailRegion.tsx`
| testid (scoped) | element | interaction | expected outcome | layer | status |
|---|---|---|---|---|---|
| `rail-tab` (under `[data-pane-id]`) | rail tab | click | that rail pane becomes active | FE | ⬜ |
| `rail-tab-close` (under `[data-pane-id]`) | rail tab close (×) | click | pane count −1 | FE | ⬜ |
| `rail-tile-close` (under `[data-pane-id]`) | tile-frame rail pane close | click | pane count −1 | FE | ⬜ |
| `rail-split-handle` | rail split resize | drag | rail split ratio changes (assert geometry) | FE | ⬜ |

### Floating surfaces — `FloatingSurfaceLayer.tsx`  *(ON PATH: `TiledLayout` renders it)*
| testid (scoped) | element | interaction | expected outcome | layer | status |
|---|---|---|---|---|---|
| `float-surface-drag` (under `[data-floating-overlay]`) | overlay title bar | drag | overlay position changes (assert transform) | FE | ⬜ |
| `float-dock-main` | Dock back to main | click | overlay removed; surface back in main | FE | ⬜ |
| `float-dock-right` | Dock to right | click | overlay removed; surface in right region | FE | ⬜ |
| `float-surface-close` | Close floating surface | click | overlay removed | FE | ⬜ |

### Floating windows — `FloatingWindowLayer.tsx`  *(**DEAD — zero importers, not mounted; exclude / delete candidate**)*
~~`win-titlebar` / `win-dock` / `win-min` / `win-max` / `win-close` / `win-restore`~~ — **not rendered anywhere on the `/` path.** Verify-and-delete (tracked with the [[project_lens_chat_renderer_cutover]]-style cleanup), not a test target.

### Workbench slots — `WorkbenchSlot.tsx`  *(**OFF-PATH**: only referenced by `layoutMaxStore` + the dead `FloatingWindowLayer`; not on the tiled `/` shell)*
`slot-tab` / `slot-tab-close` / `slot-restore-right` / `slot-hide-right` — **not mounted on `/`.** Confirm whether the slot layout is still reachable by any route; if not, treat as DEAD. Park until confirmed.

### New-pane picker & error boundary — `NewPanePicker.tsx`, `RegionErrorBoundary.tsx`
| testid | element | interaction | expected outcome | layer | status |
|---|---|---|---|---|---|
| `region-retry` | Retry (error fallback) | click | crashed region re-renders | FE | ⬜ |
| `newpane-files` | Files card | click | pane converts → explorer (`convertSurface`) | FE | ⬜ |
| `newpane-notes` | Notes card | click | pane converts → events surface | FE | ⬜ |
| `newpane-terminal` | Terminal card | click | **pane converts → shell surface** (`convertSurface`) | FE | ⬜ |
| `newpane-terminal` (content) | — | — | shell actually runs commands | BE | ⬜ |
| `newpane-sidechat` | Side chat card | click | **pane converts → chat surface** (`convertSurface`) | FE | ⬜ |
| `newpane-sidechat` (content) | — | — | chat streams a turn | CHAT | ⬜ |

### Title bar & window controls — `TitleBar.tsx`, `NativePaneWindow.tsx`
| testid | element | interaction | expected outcome | layer | status |
|---|---|---|---|---|---|
| `titlebar-file-menu` | File menu (☰) | click | file dropdown opens | FE | ⬜ |
| `titlebar-menu-context-explorer` | Context Explorer item | click | Context Explorer pane mounts | FE | ⬜ |
| `titlebar-menu-context-explorer-float` | Float Context Explorer | click | it opens floating | FE | ⬜ |
| `titlebar-menu-context-explorer-window` | Context Explorer Window | click | native window | BE | ⬜ |
| `titlebar-toggle-sidebar` | Hide/Show sidebar | click | left rail toggles | FE | ⬜ |
| `titlebar-profile-chip` | profile chip | click | **NO-OP today** — `WorkbenchShell` doesn't pass `onProfileClick`. Out of scope until the handler is wired. | — | ⬜ |
| `titlebar-session-chip` | session/context chip | click | opens Context Explorer | FE | ⬜ |
| `titlebar-window-minimize/maximize/close` | window controls | click | native window command (Tauri IPC) | BE | ⬜ |
| *(cwd chip)* | — | — | not rendered — `WorkbenchShell` passes `cwd={null}` | — | n/a |

### App header, tabs & chip controls — `AppHeader.tsx`, `header/*Controls.tsx`, `SessionDetailsModal.tsx`
| testid | element | interaction | expected outcome | layer | status |
|---|---|---|---|---|---|
| `header-conversation-menu` | Conversation menu (⋯) | click | dropdown opens | FE | ⬜ |
| `header-menu-details` | Details item | click | **SessionDetailsModal opens** (modal-open is FE; field hydration is best-effort/BE) | FE | ⬜ |
| `header-pane-tab` (scoped) | right-panel pane tab | click | that pane focuses | FE | ⬜ |
| `header-pane-tab-close` (scoped) | pane tab close (×) | click | pane closes | FE | ⬜ |
| `header-add-pane` | New pane (+) | click | new-pane picker opens | FE | ⬜ |
| `header-toggle-sidebar` | rail toggle | click | left rail toggles | FE | ⬜ |
| `header-back` / `header-forward` | history nav | click | history index moves (click+history FE; session load BE) | FE | ⬜ |
| `header-side-maximize` | Maximize/Restore side | click | right region maximizes/restores | FE | ⬜ |
| `header-side-toggle` | Hide/Show side | click | right region toggles | FE | ⬜ |
| `header-projection-toggle` | projection mode | click | current↔activity projection toggles | FE | ⬜ |
| `header-profile-chip` | Model/Profile chip | click | profile dropdown opens (`refreshProfiles`) | BE | ⬜ |
| `header-api-mode` | API mode select | click | call/stream dropdown opens | BE | ⬜ |
| `header-shell-toggle` | Shell toggle | click | bottom dock shows/hides | FE | ⬜ |
| `header-notes-popover` | Notes popover | click | notes preview opens | FE | ⬜ |
| `header-tasks-popover` | Tasks popover | click | tasks/notes/tools (`listSessionTools`) | BE | ⬜ |
| `session-modal-close` / `-backdrop` | modal × / backdrop | click | modal closes | FE | ⬜ |
| `session-modal-copy-id` | Copy session ID | click | id copied; ✓ shown | FE | ⬜ |
| `session-modal-json-fold` | JSON `<details>` | click | meta value expands/collapses | FE | ⬜ |

### Command palette — `CommandPalette.tsx`
| testid | element | interaction | expected outcome | layer | status |
|---|---|---|---|---|---|
| `palette-open` | Cmd/Ctrl+K | keyboard | palette toggles | FE | ⬜ |
| `palette-input` | search input | type | command list filters | FE | ⬜ |
| `palette-nav` | ↑/↓ | keyboard | active item moves | FE | ⬜ |
| `palette-run` | Enter | keyboard | active command runs | FE | ⬜ |
| `palette-dismiss` | Escape / backdrop | keyboard/click | palette closes | FE | ⬜ |
| `palette-cmd-open-settings` | "Open Settings" | click | Settings opens | FE | ⬜ |
| `palette-cmd-open-${page}` | Open Extensions/Agents/Profiles/Scaffolds | click | that pane opens | FE | ⬜ |
| `palette-cmd-reload-themes` | "Reload themes" | click | theme reapplied | BE | ⬜ |
| `palette-cmd-new-conversation` | "New conversation" | click | session created | BE | ⬜ |
| `palette-cmd-switch-profile` / `-open-session` | "Switch profile…" / "Open session…" | click | profile switch / session load | BE | ⬜ |

---

## Area index *(remaining — populate + audit per the GATE before tests)*

| Area | Source root | ~count | FE / BE / CHAT | status |
|---|---|---|---|---|
| **Workbench / layout** | `src/ui/workbench/**` | ~60 reachable | mostly FE (win-*/slot-* excluded as DEAD/OFF-PATH) | ✅ populated above |
| **Shared primitives & overlays** | `src/ui/design/**` | ~15 | FE (Toast dismiss, Prompt/Confirm dialogs, TabStrip, Menu/Tooltip/Popover) | ⬜ to populate |
| **Chat — composer & affordances** | `chat/composer/**`, `chat/rows/**` | ~25 FE | model picker, reasoning chip, usage ring, token toggle, copy, dock/auxbar toggles | ⬜ to populate |
| **Chat — turn behaviors** | `chat/**` | ~30 | CHAT (send, control-requests, tool rows, rewind, suggestions, reasoning/thoughts) | ⬜ deferred (simulator) |
| **Chat — floating chat window** | `FloatingChatWindow.tsx` | ~8 FE | drag/min/max/dock/promote/close/sidebar/session-row | ⬜ to populate |
| **Appearance settings** | `app-pages/settings/AppearancePage.tsx` | ~33 FE | theme buttons, color pickers, font selects, sliders, toggles, reset | ⬜ to populate |
| **Other settings** | `app-pages/settings/**` | ~15 | nav/prefs FE; archived chats BE | ⬜ to populate |
| **Context Explorer surface** | `features/context-explorer/**` | ~25 | tab switches/folds/copy FE; session select/refresh/snapshots BE | ⬜ to populate |
| **File explorer** | `features/explorer/**` | ~6 | view toggles/filter FE; tree open BE | ⬜ to populate |
| **Projects rail & modals** | `features/projects/**` | ~40 | section toggles/view-toggle FE; nav/CRUD BE | ⬜ to populate |
| **Profiles / agents / scaffolds** | `app-pages/marketplace/**`, `settings/profile/**`, `AgentsPage.tsx` | ~60 | form fields FE; save/apply/delete/load BE | ⬜ to populate |
| **Extensions — action board** | `ui/extensions/action-board/**` | ~76 | detail fields/views/search FE; rail nav/persistence BE | ⬜ to populate |
| **Extensions — projects dashboard** | `ui/extensions/projects-dashboard/**` | ~40 | drag/resize/edit toggles FE; CRUD/IPC BE | ⬜ to populate |
| **Extensions — project wiki** | `ui/extensions/project-wiki/**` | ~24 | comment drafts/pins/selection FE; doc CRUD BE | ⬜ to populate |

**Reality check:** discovery surfaced ~400+ interactable elements, but some target **dead** (`FloatingWindowLayer`) or **off-path** (`WorkbenchSlot`) UI, and **none** are runnable until the test-runtime harness + spec tree exist. The FE rows become the backlog only **after** their area is populated and audited (the GATE).
