# Editor plane (C42)

**Status:** 🟦 DEFINED (ratified 2026-11-25) · **Spec:** manager / guest · **Owner:** core Lens editor (`src/ui/features/editor/`) · **Registry:** [00-index.md](./00-index.md) (row C42).

**Related:** [file-version-recovery.md](./file-version-recovery.md) (C29, file saves), [comment-threads.md](./comment-threads.md) (C39, `file_range` ranges), [comment-threads-ui.md](./comment-threads-ui.md) (C40), [cardinal-surface-instance-state.md](./cardinal-surface-instance-state.md) (C31), [surface-header-descriptor.md](./surface-header-descriptor.md) (C36), [kernel-internals-doors.md](./kernel-internals-doors.md) (C25, `kernel:*` doors).

Lens has one text editor (`src/ui/features/editor/`). It edits consumer-supplied in-memory documents and reports text and save requests back to its consumer. It has no storage, save, or persistence authority of its own. Files and Coding Mode use it through the compatibility wrapper `src/ui/features/editor/CodeMirrorViewer.tsx`; manifest plugins access it through the `kernel:editor-plane` capability and `ctx.editorPlane`. (Binary PDF editing uses the separate unified `PdfFileViewer` surface governed by C30, C39, and C40, not C42.)

## Scope and non-goals

In scope:
- the editor's document model, view host, extension hooks, and compatibility wrapper in `src/ui/features/editor/`;
- the `kernel:editor-plane` plugin door (`ctx.editorPlane`) and its public `@lens/plugin` type/limit surface;
- the rules every built-in and plugin consumer relies on.

Non-goals (hard boundaries):
- **No file or storage authority.** The editor never reads or saves files, never reaches another pane's document, exposes no clipboard API to plugins, sends nothing to an agent, and creates no comment thread. Files' durable writes remain with C29's confirmed compare-and-set save (`useFileEditing.ts`).
- **No network or asset loading.** Nothing is fetched by URL. Live Markdown Preview renders no images.
- **No raw CodeMirror across plugin boundaries.** No `EditorView`, `EditorState`, `dispatch`, or `@codemirror/*` / `@lezer/*` / `@replit/codemirror-vim` type or import crosses `@lens/plugin` or `ctx.editorPlane` in v1.
- **No spellcheck in core.** The content element keeps CodeMirror's default `spellcheck="false"`, and no Electron, preload, or main-process spelling bridge or dictionary provisioning is added. Core supplies declarative **Marks** and **Contributed Context Items**; plugins supply proofing through those hooks.
- **No settings store in core.** Opt-in preview switches live in Lens's Experimental settings store (`lens.experimental.v1`); plugins persist their own settings.
- **No host chrome.** The editor renders inside its consumer's surface (H0 / C36) and adds only shared overlay primitives (`ContextMenu`, `Tooltip`, `Popover`) from `src/ui/design/primitives/overlays/` plus in-editor status lines.

## Live defaults and preview scope

On Gateway mobile, **Upload file** in All files opens a temporary
host copy through the same file-open and edit guards. Leaving that visit
retires the pending chooser. The path strip stays visible without hover at
760px or narrower. Native file creation is unavailable.

- **Right-click context menu:** **ON by default** in Files and Coding Mode (Cut, Copy, Paste, Select all, and Find when Find is available). Uses `navigator.clipboard` on explicit user click; rejected clipboard raises a visible error. Not gated by `editorPreview`.
- **Find & Replace:** **ON by default** (`@codemirror/search`, `Mod-f`) in Source and Edit views; Replace is offered only when editable. Does not apply to rendered Markdown Preview. Not gated by `editorPreview`.
- **Files bar & guards:** on a computer the Files pane has one bar: the list button, the folder (from 712 px) and the name, one button that is Edit, then Done, then Save once something changed (Discard beside it from 712 px), Comments (from 712 px) and More, which holds everything else. One press on Save or Ctrl+S writes and the edit goes on (C29 rule 7 names what still asks); a strip under the bar appears only for a question, an error or a choice of writer. A file that cannot be edited has a lock with the reason in place of Edit, and the reason again under More. The phone keeps labeled `Read | Edit` controls. When Edit opens, focus moves into the text editor if the Edit button still has it. The unsaved-changes guard restores editor focus on "Keep editing", and read-only reasons stay one step away.
- **Markdown written in place:** on a computer a Markdown file that can be written opens finished and is written in at once; there is no Edit to press. The document stays its text: what is finished is drawn over it (`src/ui/features/editor/markdown/`), for the lines in sight only, except tables, which are held in a state field. The marks of a thing show while the cursor or selection touches it, a heading's and a quote's on their line, and none while the text has no focus. Three ways to see the file, in the bar and by Ctrl+K Ctrl+D: written in place, plain text, reading only; the last choice holds for every file. What cannot be written (an earlier version, a shortened or mixed-ending file) opens for reading and says why.
  - The first change begins the edit through its grant; what is typed until that is answered, or while a save runs, is kept and goes into the edit. A refusal leaves the text standing with its reason, Copy, Discard and Try again; another letter does not ask again. A save ends the edit, so the page follows the disk again, and the next change begins another.
  - A table is drawn when it can be read and has at most 400 rows; its cells are small editors that own no text, so each change goes to the document at once as the smallest change of that cell, and undo is the document's. While the text cursor is inside a table (Vim, Find) its own text is shown. Column widths are kept by file and table in `lens.files.tableWidths`, never in the file. The reading view of the pane shows the same table with the same widths; they are pulled while writing.
  - The editor opens and loads nothing itself: pictures and links go through `MarkdownDoors`, which the pane fills with the reading view's own rules. Markup in the file is never made real while writing.
  - Comments stay beside the saved text in the reading view: the Comments button and a chosen comment lead there, with the usual question when text is unsaved.
- **Files pane entry ( files-v5a):** Files in the rail, Files in center, and the left rail's Files in center shortcut open the one Files pane, with its existing file tabs, drafts, and writer. On a phone an open file is a sub-tab beside **All files** (the project tree). On a computer one list replaces the tabs: the open files with their unsaved mark and Close, then the projects and the working (or home) folder. The pane's width alone decides its form (`src/ui/workbench/listPane/`, which the pane shares with others and which knows nothing of files): from 712 px the list stands beside the file and comments in a column at the right, as long as the file keeps 420 px between them; else comments are a drawer over the file, and under 712 px the list is one too, under the bar. A drawer closes by choosing a file, Escape, its button or a press beside it. With nothing open in a small pane the list is the page itself. Comments are cards in the order of the file: the words they are on, who said what, and `Not sent yet` or `Not saved yet`. The picked one opens in its place among them. Send stands at the foot of the column as long as a comment waits, and above the file while the column is shut; other open files with waiting comments are named there and lead to that file, since each file has its own owner. A comments column beside the file stays open from file to file. In code the text begins on the line of the file's name; mark, number and fold arrow share the space before it (a fourth digit pushes it a little). A `+` stands in place of the number under the pointer: one press comments on that line, a drag or Shift chooses more lines first. Lines with an open comment are tinted. Its borders can be pulled: the list keeps at least 180 px and leaves the file 300, or 420 beside a comments column; pushed under 110 px it goes away. The widths of column, drawer and comments are kept for the next start. Ctrl+P finds a file by name in the linked folders and the working folder; the link button beside the name, the empty part of the bar and Ctrl+L turn the name into the full path, selected, in both sizes; Enter opens it, Escape or leaving puts the name back. A path in the search (it begins with `/`, `~/` or a drive letter) is offered first, then what begins like it on disk. `~/` is resolved by the computer the files are on. A folder opens in the list, or, outside the listed folders, in the search. The read rules decide what may be opened, as for any file; F2 renames. There is no separate Editor face. **Open file** uses the native chooser; hosts without it still support the absolute path field in the hover path strip. Switching to All files does not close an edit or discard a draft. Choosing a file grants nothing by itself; it enters the existing workspace read and edit admission flow.
- **A table file (`.csv`, `.tsv`) on a computer** opens as a table (`src/ui/features/explorer/table/`); More has Show the text and Show the table. Both write the same draft, so Save, Discard, guards and versions are those of any text file. What is not changed is written back byte for byte: quotes, spaces, line ends, rows of uneven length, a byte order mark. Sorting changes only what is seen. A press on a row's number comments on the lines it stands on. A file that is cut short, too large or has a broken quote stays text, and More says why. On a phone it is text, as before.
- **Tools over a picture, a web page and a PDF on a computer** float at the foot in one dock (`src/ui/workbench/listPane/PaneDock.tsx`, neutral). Picture: Look, Note, size. Page: Look, Note on an element, Desktop, Phone width. Note opens the review of that file with its tools in the same dock; a half written note is kept while somebody only looks. PDF: Select, Highlight, Note, Text, Draw, Sign, Ask, size, and a last button that opens the toolbar with every tool; Text, Draw and Sign leave the dock in the small size and stay in the toolbar. The line to ask an agent shows when it is asked for (its button, Ctrl+K) and as long as something is typed in it. A PDF that fits follows the width of the pane. The phone and other hosts keep their toolbars.
- **New file and Rename in the list:** the name is typed in the row where the file stands. Enter keeps it, Escape leaves it. New creates one empty file in the folder of the shown file (else the chosen folder, the project's sole linked folder or the working folder) and opens it for editing. Rename stays in the file's folder; a shown file with unsaved text goes through the save-or-discard guard first. Both use the doors in [user-action-facts.md](./user-action-facts.md) and are absent on Gateway mobile. Comments and earlier versions are kept by path and do not follow a rename: when there are any, the field says so in one sentence, and Enter pressed before that sentence was shown only shows it.
- **New file in another folder:** The native dialog names and places the file before Lens creates anything. The current file's parent, or the project's sole linked folder when there is no open file, may suggest a starting folder. Only the location confirmed in the dialog is used. Main exclusively creates an empty file (never overwrites) and returns its exact path to the same admitted document. The pane opens it through its normal read/edit admission and uses the existing save transaction for subsequent text.
- **Keystroke echo fast-path:** skips the second full-text scan and serialization on echoed `contents` in `CodeMirrorViewer`, keeping controlled typing to ≤ 1 full serialization per transaction.
- **Narrowed `editorPreview` scope (`lens.experimental.v1`, dev/prealpha builds):** gates only unfinished opt-in preview modes:
  - `editorVim` (default `false`) — native Vim keymap (`@replit/codemirror-vim`, lazy-loaded solely via `src/ui/features/editor/vim.ts`).
  - `editorMarkdownView` (default `"source"`, opt-in `"live"`) — native Live Markdown Preview (renders no images, loads no URLs).

- **The line at the top:** when the editor changes its width, the text at its top edge stays there while the lines wrap anew. The place is held in the text, not in pixels. Not on a phone, which moves the text for its keyboard.

Six standing changes apply with `editorPreview` off as well:
1. **N-1:** pure CRLF and pure CR files preserve their line endings when edited.
2. **N-2:** external `contents` updates apply as minimal diffs outside undo history with the external-change annotation and never echo `onChange`.
3. **N-3:** mixed line-ending files open read-only on every path with the visible reason: `"This file mixes line endings. Editing is off so they are not changed."`
4. **N-4:** same-path wrapper document replacement (fresh undo history) occurs only when a pure entry's new text contains a line break with a different separator, or when mixed text changes (including to one line). Pure CRLF/CR → single line keeps its separator, handle, and history; unchanged mixed text is a no-op.
5. **N-5:** the editor host holds a permanent, neutral inner `div` mount (no `tabindex`, no `role`), the context menu's trigger, into which the editor view mounts.
6. **K-1:** the command palette's unchanged matcher (`(metaKey || ctrlKey) && key.toLowerCase() === "k"`, all 12 normalized Ctrl/Meta+Shift/Alt `k` strokes) runs in the capture phase on `window` (`preventDefault()` + `stopPropagation()`) before any editor, vim, or declared binding.

## Core editor substrate (Phase A — ratified)

In Files, an explicit Vim write command confirms the current edit through its
bound writer. `:w` keeps the file in Edit on the saved baseline, renewing the
workspace grant when needed. `:wq` and a dirty `:x` close the originating file
after a successful write. A clean `:x` closes immediately. `:q!` discards the
draft and closes the file. A change operator and its Insert-mode text (typed
or pasted) share one undo step. Pending writes preserve Vim marks. Dismissing
the command palette with Escape restores focus to the editor that opened it.

### Document model & coordinates

- **Identity.** Each document gets a unique host-minted `EditorDocumentId` (never pane id, tab, or path; never persisted in C31 surface params, layout, or instance state).
- **Counters.** `version` increases on every document-changing transaction; `selectionGeneration` increases on every selection-setting or document-changing transaction; `viewGeneration` increases on every view attach.
- **Save acknowledgment.** `acknowledgeSaved({ version, revision })` records the consumer's persistence claim (`revision`: 1..128 chars) and returns `"ok" | "older" | "unknown-version" | "disposed"` (throwing `TypeError` for malformed revision or non-integer version). `dirty` is `savedVersion === null ? version > 0 : version !== savedVersion`.
- **Coordinates.** `EditorRange` is in CodeMirror document units (UTF-16 line text + 1 per line break). `C39FileRange` (1-based lines, 0-based UTF-16 columns, end exclusive) is the only boundary coordinate; `lensCursorColumnToC39(col) = col - 1`.

### Text serialization and line endings

- **One serializer (`core/serialize.ts`).** Every full-document string comes from `serializeDocument(state)` and every slice from `serializeRange(state, range)`. `Text.prototype.toString` is never used for content. A source-boundary test forbids `sliceDoc`, `sliceString`, or `Text#toString` on content outside `core/serialize.ts`.
- **One outward boundary (`outwardText()`).** Pure documents serialize with their separator; mixed documents read from the original bytes through a line-start map (`createMixedSource`) and are never normalized.
- **Inserted breaks normalized.** All host entry points (clipboard filter, menu Paste, `replaceRange`, external sync, vim puts) plus the `normalizeInsertedBreaks` transaction-filter backstop ensure no raw mismatched breaks commit inside lines.

### Change notices, save requests, flush, and disposal

- **Phases:** `open`, `delivering`, `disposing`, `disposed`.
- **Version-owned acknowledgment:** a notice is pending iff `version > max(deliveredVersion, inFlightVersion)`. Triggers: idle (`idleMs` 100..5,000, default 500), `flush()`, blur, unmount, `pagehide`, dispose.
- **`busy` semantics:** `flush()` returns `{ status: "busy", version }` and `requestSave()` returns `"busy"` when a delivery or save request for the same document is already on the call stack (re-entry from inside `onChange` / `onSaveRequest`). No callback runs and nothing recurses. The caller may assume only that the in-flight delivery covers its captured version and that newer edits will either be delivered by a single follow-up round (`flush`/`blur`/`unmount`/`pagehide`) or remain pending with the idle timer armed.
- **Disposal (`dispose({ unsaved?: "warn" | "consumer-owns" })`):** enters `disposing` (blocking further edits), delivers at most one final `reason: "dispose"` notice (no follow-up round), evaluates `dirty` once, finalizes the retained snapshot once, and clears all timers, `pagehide` registrations, tracked ranges, marks, and pending contributed results. Post-callback synchronization re-checks lifetime so a callback that calls `dispose()` and then throws leaves zero timers, registrations, or future callbacks.
- **View unmount vs. disposal:** view unmount detaches the view and delivers `reason: "unmount"`, retaining document state, selection, history, and scroll anchor. After `dispose()`, retained reads (`id`, `state()`, `text()`, `slice()`, `toFileRange()`, `fromFileRange()`) serve only the frozen finalization snapshot; mutators return `"disposed"`; `selection()` returns `null`; `reveal()`/`focus()` return `false`; `dispose()` is idempotent.

### Committed ownership & fenced callbacks

- Documents, views (`useLayoutEffect`), timers, listeners, and `pagehide` flushers are allocated only in committed effects (never during render; StrictMode-safe; one view per document).
- Every consumer callback (`onChange`, `onSaveRequest`, `onMenuAction`, `contributeContextItems`, `onKeyCommand`, `onMarkAction`, host items, `:w`) passes through `core/fence.ts`, which isolates throws, reports once per document + callback kind, and enforces document-phase or view-generation currency.

### Tracked ranges, `freeze()`, and `replaceRange()`

- `trackRange(range)` tracks up to 512 live non-empty ranges per document, mapped through transactions (`deleted` when empty).
- Tracked ranges are privately bound to their issuing document via a module-private `WeakMap` (`trackedRangeOwners`). `replaceRange` classifies the target from that map before reading any property.
- `freeze()` succeeds only when `savedVersion === version`, producing a `FrozenAnchor` (`quote` ≤ 4,000 doc units, `before`/`after` ≤ 500 doc units, never splitting a surrogate or CRLF pair). `toC39Anchor(anchor)` normalizes to LF and refuses whitespace-only or > 4,000-char quotes.
- `replaceRange({ target, expectText, expectVersion?, insert, selection? })` applies as a single undo step (`isolateHistory: "full"`, `userEvent: "input.replace.plugin"`) with 10-step ordered validation:
  1. `disposed`/`disposing` → `refused/disposed`
  2. malformed request → `refused/invalid`
  3. contained target inspection (forged/foreign/released tracked range, non-plain record, any own accessor property, or own `current` property → `refused/invalid`; deleted tracked range → `stale/range-deleted`)
  4. lifetime re-check after inspection → `refused/disposed`
  5. invalid or surrogate-splitting range → `refused/invalid`
  6. insert > 1,048,576 units → `refused/too-large`
  7. read-only (including mixed) → `refused/read-only`
  8. `expectVersion` mismatch → `stale/version-mismatch`
  9. serialized slice !== `expectText` → `stale/text-mismatch`
  10. apply with separator-normalized breaks; host never relocates a target.

### Marks

- `setMarks(layer, marks, { version? })`: up to 8 layers × 5,000 marks (`highlight | underline | strike | insert`), layer/mark ids matching `^[A-Za-z0-9._:-]{1,64}$`.
- 6 tones strictly mapped to defined CSS tokens in `src/ui/design/foundations/tokens.css`:
  - `neutral` → `--lens-text-muted`
  - `accent` → `--lens-accent`
  - `positive` → `--lens-good`
  - `warning` → `--lens-warning`
  - `danger` → `--lens-danger`
  - `info` → `--lens-project-blue`
- Invalid marks are dropped individually and counted; a 9th layer or invalid layer name drops that call's marks; stale `version` returns `"stale"`.
- Keyboard-accessible hints via host-owned `role="tooltip"` overlay + `aria-describedby` + `aria-live="polite"` region + caret-menu actions (no `title` attribute).

### Contributed context items

- `contributeContextItems` contributes up to 8 items to the menu's first section for the pointer position (window: whole line if ≤ 2,000 units else 2,000 units around pointer inside the line, never splitting surrogate pairs).
- **Honest UI-thread limit:** the contributor is trusted in-process JS; the host cannot preempt synchronous blocking, so the contract guarantees only that late, stale, or throwing results are never adopted and never block the core menu from opening.
- **150 ms monotonic deadline** (`deadline = performance.now() + 150`) checked at four points: (1) immediately after sync return, (2) after promise settlement (before reading candidates), (3) after bounded extraction/validation, (4) immediately before adoption.
- **Contained extraction:** inside one `try`, read `length` once, inspect at most 32 candidates, read each field (`id`, `label`, `target.from`, `target.to`, `expectText`) once into primitives, validate `id` regex + dedup first valid + `label` (1..80 cp, non-whitespace) + `target` within pointer's line and ≤ 2,000 units + `expectText` equals serialized slice at captured version, keep at most 8, then re-verify exact ownership (`documentId`, live `viewGeneration`, menu/request id, `version`, `selectionGeneration`, deadline).
- Picking delivers host-copied `{ target, expectText }` via `onMenuAction`; the consumer applies edits via `replaceRange`.

### Keys, precedence, and commands

- **Reserved chords (never claimable):** `Mod-s`, `Mod-f`, `Mod-z`, `Mod-y`, `Mod-Shift-z`, `Mod-a` in both Ctrl and Meta forms on all platforms, plus all 12 normalized palette `k` strokes (`Ctrl`/`Meta` with `k`, any `Shift`/`Alt`).
- **Key identity:** CodeMirror modifier spellings only (`Command-` and `Option-` refused); single-letter keys lowercase; prefix conflicts and duplicates refused (first wins); max 32 bindings.
- **Global handlers:** host respects `defaultPrevented` in both preview states. The left-rail Cmd/Ctrl+B shortcut never acts from inside `data-lens-editor-scope`, including Read and Edit with Vim off. Escape coordinator's existing guard (`escapeCoordinator.ts:89`) is cited and tested, not altered; floating chat capture-phase Escape defers to a one-shot bubble listener on `data-lens-editor-scope`.
- **Commands (`runCommand`):** `edit.*` (headless), `search.*` (mounted view + search), `md.*` (markdown-only, headless), and declared `textCommands` (`wrap`, `linePrefix`, `stripInline`, max 32, language-neutral, resolved only from the currently attached view's validated declarations; core id collisions and duplicates refused, first wins).

## Plugin door (Phase B / B1 — ratified)

- **Capability:** `"kernel:editor-plane"` in `fixedCapability` (`src/plugin/schema/lens-plugin-manifest.schema.json`, regenerated TS + Python schemas).
- **Host grant:** `buildCtx` grants `ctx.editorPlane` (`EditorPlaneContract`: `version: 1`, `facilities`, `openDocument`, activation-bound `Editor`) only when `"kernel:editor-plane"` is declared; undeclared plugins receive `undefined`.
- **`@lens/plugin` exports:** re-exports public types and frozen `EDITOR_LIMITS` from `src/plugin/editor-plane.ts` only. No editor component, no CodeMirror or Lezer types or imports.
- **Activation fencing:** each activation owns an editor-plane lifetime. On activation retirement (deactivation, retry, failure, or supersession), the lifetime synchronously disposes all live owned documents so each still delivers its final `reason: "dispose"` notice before further callbacks are cut off; subsequent `openDocument` calls return `{ status: "retired" }` and the activation-bound `Editor` renders inert.
- **Per-owner document limit:** at most `64` (`EDITOR_LIMITS.documentsPerOwner`) live documents per owner; exceeding returns `{ status: "limit" }`.
- **Import & singleton gates:**
  - Plugin-import boundary check refuses `@codemirror/*`, `@lezer/*`, and `@replit/codemirror-vim*` imports in `plugins/*/ui/**`, `@lens/plugin`, and `core/types.ts`.
  - Vite `resolve.dedupe` pins CodeMirror/Lezer singletons so linked plugins never load duplicate state instances.

## Key limits (`EDITOR_LIMITS`)

| Limit | Value | Limit | Value |
|---|---|---|---|
| `textUnits` | 8,388,608 UTF-16 | `replaceInsertUnits` | 1,048,576 |
| `idleMs` | 100..5,000 (default 500) | `documentsPerOwner` | 64 |
| `trackedRangesPerDocument` | 512 | `quoteUnits` / `contextUnits` | 4,000 / 500 |
| `markLayers` / `marksPerLayer` | 8 / 5,000 | `markActions` / `markHint` | 3 (≤24 cp) / 200 cp |
| `menuItems` / `menuItemLabel` | 12 / 40 cp | `keys` / `textCommands` | 32 / 32 |
| `contributedCandidatesInspected` | 32 | `contributedItems` / `Label` | 8 / 80 cp |
| `contributedTargetUnits` | 2,000 UTF-16 | `contributionWindowUnits` | 2,000 doc units |
| `contributionDeadlineMs` | 150 ms (monotonic) | `labelCodePoints` / `revisionChars` | 120 / 128 |

## Explicitly held / deferred (out of v1 ratification)

1. **`file_range` v2 multi-repo comment-on-selection hosting (HELD):** C39's current `<projectId>:<path>` key collides across multiple repositories in one project. Comment-on-selection hosting remains held pending a separate C39/C40 review approving a resource-aware subject `(projectId, resourceId, path)` and all six unhold conditions: (1) unambiguous cross-repo subject identity; (2) `projectId`/`resourceId`/root captured at file open, never from current `selectedResource`; (3) `acknowledgeSaved` from host-confirmed saved contents of that exact file; (4) existing threads drawn as marks and re-anchored only by exact unique quote match (else stale); (5) Files stays out until it has a reviewed project/resource resolver; (6) anchor text normalized via `toC39Anchor` (LF-only, non-whitespace, ≤ 4,000 chars). The existing Files code-view `lineComments` wiring (`src/ui/features/editor/features/lineComments.ts`) does not lift this hold.
2. **Vim `"+` system clipboard register (HELD):** Stays OFF pending a valid non-throwing mechanism (never `defineRegister("+")`, which throws on `@replit/codemirror-vim` 6.4.0) and separate security/clipboard review.
3. **Trusted raw CodeMirror extensions (`uses: ["codemirror"]`):** Deferred to a future contract amendment.
4. **Phase C adoption (unratified outline):** Plugin adoption (e.g. spellcheck proof via Marks + `contributeContextItems`) and Files/Coding Mode migration to per-tab documents with `editorPreview` retirement.

## Verification & isolation (standing rules)

Driven or measured Electron runs require a verified isolated network namespace, a private mount namespace with private propagation, a run-owned private Xvfb, exact process-inventory allowlisting (browser + position-(i) zygote + attributed primary-window renderer under documented `sandbox: false` base exception + named non-Chromium tooling), and read-only staged dependency mounts for reference checkouts. Packaged runs do not start until packaged-specific evidence is reviewed (`not attempted` is eligibility, not a runtime failure). Static sourcemap single-copy checks require no Electron launch.
