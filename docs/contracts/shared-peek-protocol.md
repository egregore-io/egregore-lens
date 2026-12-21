# Shared Peek Protocol Contract (T-1735 / T-1739)

Status: RATIFIED (Operator signed off T-1735 v2 / 18 checks, 2026-12-17) · authored Sender · host build Reviewer
Hub: [00-index.md](./00-index.md) · Theme scoping: [overlay-host.md](./overlay-host.md#theme-inheritance-across-placements-t-1740)

## 1. Decision — one host frame, plugin-owned peeks, scoped themes

A peek belongs to the object pointed at. Lens owns the single host frame (`ReferencePeek`, `PeekShell`, `ProtocolPeekCard`): placement, hover/click/focus, standard header controls (Pin, Expand/Collapse, Close), keyboard/Escape, phone modal sheet (`usePhonePeekGesture`), focus return, and accessibility.

Plugins and built-in extensions declare peek kinds (`contributes.peeks[]` in `lens-plugin.json`, or `registerBuiltinPeekOwner` via `@/ui/extensions/host` with identical validation) and supply either:
- **`mode: "description"`**: validated plain-data sections (`text`, `markdown`, `fields`, `list`, `timeline`, `stream`) and actions drawn by the host; or
- **`mode: "custom"`**: a React `Body` component (allowed only for UI-capable plugins) mounted inside `PeekShell`'s scrolling slot under a crash-isolating ErrorBoundary with safe fallback to described sections or an unavailable state.

## 2. Registration & Dispatch-Once Semantics

- Registry key is `${pluginId}:${kind}`. Reserved namespaces (`lens.*`, `host.*`, `builtin.*`) are restricted to built-ins / first-party Lens plugins.
- Duplicate owners, unsupported versions (`version !== 1`), invalid modes, `Body`/mode mismatches, plain-data plugins declaring `custom`, and unbound declarations all fail closed.
- **Dispatch once**: when a confirmed `PeekProvider` is registered for a target or reference kind, a `null` result, denied confirmation, or error ends the visit cleanly without falling back to legacy `peek()`. Only when no protocol provider exists does the legacy path (`openPeekSession`, `openChannelPeekSession`, `peek`) run.

## 3. Snapshot, Rich Content & Action Bounds

- `Visit.read()` is synchronous and follows React `useSyncExternalStore` snapshot identity semantics.
- Snapshots are bounded to **8 sections**, **20 rows per section** (`stream` keeps the **latest 20 rows** with stable unique IDs), and **4 unique plugin action IDs** across footer actions and list row `actionId`s combined.
- Unknown `actionId` invocations are rejected fail-closed without calling `visit.run`.
- `markdown` uses the safe `TaskDescription` renderer with recursive preview suppression; `person` uses existing Lens `PersonChip` / `Identicon` without replacing or recolouring avatars; `priority` uses `PriorityGlyph`; `status` uses validated host vocabulary keys with neutral text fallback for unknown keys.

## 4. Theme Scoping & Portals (reusing T-1740)

- Project-owned peeks scope via `ProjectThemeScope(projectId, tab)` (explicit tab override -> project default -> Lens).
- Plugin-themed peeks scope via `ThemeScope(resolvePeekThemeAttributes(...))` using semantic `data-*` attributes only (no global selectors or arbitrary CSS strings).
- Unknown, ambiguous, or unavailable projects fall back to neutral Lens styling (`ThemeScope value={null}`).
- Nexus agents/channels keep Nexus identity even when linked to a project.
- All portals inside `PeekShell` (`PeekComposer`, menus, tooltips, popovers) inherit their own shell's `ThemeScope` via `useThemeScopeProps()`.

## 5. Lifecycle & Scoped Drafts

- `peekCardsLoader.ts` shares one chunk promise across concurrent visits and discards failed loads for retry.
- Target switches abort in-flight resolution, reject stale generations, and dispose the prior `Visit` once.
- Plugin disable/deactivation immediately unregisters its peeks, disposes active/pinned visits, and hides protected content.
- `agentPeekDrafts.ts` provides `scopedPeekDraftKey(target, scope)` (keyed by resolved target + authorized scope including node/thread) with transparent legacy-key migration so drafts survive collapse/close/failure without leaking across scopes.

## 6. Acceptance Matrix (18 Checks)

All 18 checks (01 Registration through 18 Portals) are verified in `src/ui/features/references/chips/sharedPeekProtocol.test.tsx` and the manifest schema test suites.
