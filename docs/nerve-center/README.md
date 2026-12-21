# Write a Nerve Center page

Start with a Markdown file. Write for a human reader first: plain sentences, clear structure, and clickable links that open inside Lens.

## Writing standards

Nerve Center pages follow two tiers of rules. The checker (`scripts/lens-cli projects page check`) **errors** on enforced rules and refuses saves until fixed; advisory rules print **hints** only and never block a save.

### Enforced rules (checker errors)

1. **Page titles:** Use sentence case in plain words, at most 60 characters. Never include ticket or decision IDs (`T-123`, `D-88`), em-dashes (`—`), ampersands (`&`), leading dates, or page-type prefixes (`RCA:`, `Report:`, `Plan:`). Put the ticket ID, date, and page type in front matter. Example: `Screen inventory for Egregore Lens`.
2. **Generated file names:** Agents never pick file names by hand. Lens generates the slug from the title in lowercase ASCII kebab-case (at most 60 characters, unique per folder) and always reads the displayed title from front matter (or the `# ` heading), never from the file name. Omit the slug on `--create-only` saves and on `--title` renames so Lens generates it; hand-picked mismatched slugs are refused. Renames keep a redirect from the old link.
3. **One title source:** Front matter `title:` and the leading `# ` heading must match (or omit the duplicate `# ` heading).
4. **Clean headings:** Use sentence case for `##` and `###` headings. Never put inline code spans or raw angle-bracket tags (`<D-88>`) inside a heading.
5. **Openable references and no inline code soup:** Write body paragraphs in plain words with at most three inline code spans per paragraph. Move file paths, symbols, commands, and fields into clickable references or a closing `## Technical details` section. Never use raw `file://` URLs or local host paths (`/home/...`, `~/.local/...`) in prose — use `lens://project/<id>/<kind>/<slug>` for Nerve Center pages and workspace-relative paths for repository files. Every linked page, ticket, decision, or repository file must resolve in Lens.
6. **Decisions as live Decision cards:** Questions for Operator inside a plan must use live `<Decision id="D-nnn" />` cards on their own lines outside lists (with `plugins: [action-board]`), never plain Markdown A/B question blocks or list items. Every Board decision that cites a plan or document must link to it with `lens://project/<id>/<kind>/<slug>`, never a bare path.

### Advisory guidance (checker hints)

- **Suggested sections per kind (optional, adapt freely):**
  - **Report:** `## Summary`, `## Findings`, `## Evidence`, `## What's next`
  - **Plan:** `## Goal`, `## Approach`, `## Steps`, `## Open questions`
  - **Document:** `## What it is`, `## How to use it`, `## Details`
- **Plain paragraphs:** Put the conclusion first, then explain why. Keep sentences short, define unfamiliar terms once, and avoid filler. Split paragraphs longer than ~120 words.
- **Responsive HTML blocks:** Use `html-lens` fences for filterable tables, visual comparisons, expandable lists, and inline SVG diagrams (see [Add a responsive HTML block](#add-a-responsive-html-block)).

## Starters

The examples below use the proposed Agent identities handoff to illustrate the same change for three audiences. They are drafts. Replace the example claims and checks with your project’s evidence.

| Start from | Save under | Keep these headings |
|---|---|---|
| [Implementation plan](starters/plan.md) | `plans` | Goals, Tasks |
| [Handoff example](starters/handoff.md) | `plans` | Goals, Tasks |
| [Review brief](starters/brief.md) | `docs` | What changed, What you need to do |
| [Verification runbook](starters/runbook.md) | `docs` | Run, Undo, Verify |

## Write the source

1. Copy a starter to your working folder and give the file a short name such as `agent-handoff.md`. Reserve `index.md` for generated navigation.
2. Keep the header between the two `---` lines. The `template` selects required headings. The `section` controls where the page appears in Directory. For example, a brief lives in `docs` and uses `section: briefs`.
3. Use a single `#` title. Write the required headings with `##`. Keep tables rectangular and escape literal pipes with `\|`. Fence code examples so their contents stay examples.
4. Add reviewed components on their own lines. `<BottomLine />` displays the header’s `bottom_line`. For `<StageTrack />`, choose a `stage` from the header’s `stages` list. These labels describe the document and do not change a ticket’s status.

To cite Board records, set `plugins: [action-board]` in the header. Replace the illustrative IDs below with real records in the same project.

```markdown
<Ticket id="T-12" />

<Decision id="D-7" />
```

Use quoted values and finish each opening tag on one line for the components above.

### Add steps and references

Set `plugins: [NerveCenter]` in the header. These components accept JSON inside braces across lines. Each step pairs a label with an instruction.

```markdown
<NerveCenter.Steps items={[
  ["Open a page", "Check the byline."],
  ["Switch sessions", "Confirm the same agent owns the page."]
]} />

<NerveCenter.Reference title={"Agent identities"} section={"Plans"} />
```

For a sample handoff diagram only, use `example: true` and `plugins: [NerveCenter, Nexus]` together. Add `<Nexus.IdentityMap example={"Sender"} sessions={["Session A", "Session B"]} />`. This illustration reads no live sessions.

 The checker accepts reviewed version 1 components. JavaScript expressions, module imports and unregistered components from design previews are unsupported. A plain Markdown table is a useful fallback.

## Check before saving

Run these commands from the Lens repository root. The first command checks all four examples. The second prints the built-in plan template. Replace its placeholders before saving.

```sh
scripts/lens-cli projects page check docs/nerve-center/starters/*.md
scripts/lens-cli projects page check --starter plan
```

Check the file you actually wrote, including after shell or Python edits. Fix each reported line and repeat until the command succeeds.

```sh
scripts/lens-cli projects page check agent-handoff.md
```

The offline checker validates syntax. Lens checks whether tagged Board records belong to the project during save. A configured `--post-write` hook is advisory and needs a file path. A command-only tool event can miss a changed file.

## Check changes while you work

For a session that writes with Python, shell redirection or file replacement, run the checker once in a second terminal. Set `PROJECT_HOME` to the selected Lens project home containing the plans and docs folders.

```sh
scripts/lens-cli projects page check --watch-home "$PROJECT_HOME"
```

The initial pass includes existing eligible pages. After each change, the checker waits for matching samples two seconds apart, then prints the file and correction or an OK line. Use Ctrl+C to stop. This checks the saved bytes even when an editing tool supplies no path. Lens still verifies project references on save.

Add `--json-lines` to receive each revision’s file hash, line numbers, corrections and syntax examples as one JSON record. Check the hash against the file before editing. Examples illustrate the syntax. Supply actual names, content and project references.

## Add a responsive HTML block

Use a top-level `html-lens` fence for a visual comparison, an illustrated list or a searchable reference. Put the conclusion in ordinary Markdown above it so readers can find it in search. Keep screenshots for evidence of what a screen actually looked like.

```html-lens
<style>
  .catalog { display: grid; gap: .75rem; color: var(--lens-text) }
  .catalog summary { cursor: pointer; color: var(--lens-accent) }
  .catalog details { padding: .75rem; border: 1px solid var(--lens-border) }
</style>
<section class="catalog" aria-label="Project icon examples">
  <input data-lens-search aria-label="Search icons" placeholder="Find an icon">
  <select data-lens-filter aria-label="Surface">
    <option value="">All surfaces</option>
    <option>Home</option>
    <option>Settings</option>
  </select>
  <output data-lens-count aria-live="polite"></output>
  <p data-lens-empty hidden>No matching icons</p>
  <details data-lens-item="Map" data-lens-tags="Home|Settings">
    <summary>Map</summary>
    Plans on the Nerve Center home screen.
  </details>
  <details data-lens-item="Compass" data-lens-tags="Settings">
    <summary>Compass</summary>
    Plans in the template chooser.
  </details>
</section>
```

- Close the fence on its own line. An ordinary `html` fence shows code. Wrap an example in four backticks when teaching this syntax.
- Each block has its own styles and controls. Use semantic HTML, inline SVG shapes, accessible labels and responsive CSS. The reader supplies `--lens-text`, `--lens-text-muted`, `--lens-accent`, `--lens-surface` and `--lens-border`. Media queries use the width of the block.
- Search matches each item's text and optional aliases in `data-lens-item`. The optional filter matches one exact tag from `data-lens-tags` separated by vertical bars. Use one search field and one selector per block. The count and empty message are optional. Selections last only while the block is mounted.
- Keep document scripts, event handlers, external assets, forms and navigation out of the block. Use Markdown for links and images, and a registered component for live project data or actions. The reader isolates styles and permits no document scripts.
- Check the page before saving. In the reader, try a narrow pane, keyboard navigation, an empty search and a theme change. The page checker validates the Markdown envelope, not the visual layout.

## Save without overwriting another edit

With Lens running, set `PROJECT_ID` to the destination project and `AUTHOR` to your identity. For a new page, omit the slug — Lens generates it from your title and returns `slug`, `path`, `sha256`, and `link`.

```sh
scripts/lens-cli projects page save "$PROJECT_ID" plans --create-only --who "$AUTHOR" < draft.md
```

For an existing page, pass its current slug and `--expected-sha256 "$BASE_SHA"`. Use the hash of the original version you read. If the page has changed, compare revisions, merge your edits and check again before saving.

```sh
scripts/lens-cli projects page save "$PROJECT_ID" plans agent-handoff --expected-sha256 "$BASE_SHA" --who "$AUTHOR" < draft.md
```

To rename a page, pass `--title` and let Lens regenerate the slug and keep a redirect from the old link:

```sh
scripts/lens-cli projects page rename "$PROJECT_ID" plans old-slug --title "New clear title" --expected-sha256 "$BASE_SHA" --who "$AUTHOR"
```

The save and rename commands print JSON with `slug`, `path`, `sha256`, and `link`.

## Link a page in chat

Use the canonical Nerve Center URI when pointing to a project page or report in chat:

```markdown
[Page title](lens://project/<project_id>/<kind>/<slug>)
```

- `<project_id>` is the immutable project ID (survives project renames).
- `<kind>` is the storage folder: `plans`, `docs`, or `reports` (survives section label renames).
- `<slug>` is the page slug without `.md` (survives page title edits). Optional `#<heading>` fragments are allowed.

Example:

```markdown
[Egregore Lens — Complete Screen Inventory](lens://project/a1e99d5f62ff425297dff6ae99a220c3/reports/egregore-lens-screen-inventory)
```

Prefer this URI over raw `file://` host paths: it opens directly in the project's Nerve Center reader on both desktop and phone (including inside quoted messages), never leaks local filesystem prefixes, and stays valid across renames. Lens also resolves raw `file://` paths under a project's data directory to the same Nerve Center page as a fallback.

See the [Nerve Center contract](../contracts/nerve-center.md) for supported components, source references and validation rules.

## Return checks to a writer

A Codex PostToolUse hook can pipe one tool result into `scripts/lens-cli projects page check --feedback-home "$PROJECT_HOME"`. The checker returns guidance through that invocation's standard output. It requires a successful single-file patch whose complete resulting text matches the saved file. A duplicate event gets no second correction. Other writes, including shell commands, remain visible to the folder checker. No global hook is installed.

## Link review questions

Under `## Decisions`, give each question and its proposal a row. The heading `## Decisions for our first review` also works. Elsewhere put `<!-- lens:decisions -->` immediately above the table. Leave unrelated tables alone.

```markdown
## Decisions

| Question | Original proposal |
|---|---|
| Which example should we use? | Agent identities |
```

After saving the plan, the writer can run this correction with the project ID, plan slug, returned revision hash and agent identity.

```sh
scripts/lens-cli projects page link-decisions "$PROJECT_ID" "$SLUG" --expected-sha256 "$BASE_SHA" --who "$AUTHOR"
```

This creates an open Board decision for each new question and writes the returned references in a Decision column. Lens renders them as interactive chips. Reordering rows and revising proposals preserve the Board’s original question and ruling. Keep the plan slug stable. A changed question with an existing reference needs reconciliation. If saving fails, read the plan again before rerunning. The command recognizes decisions created before an interrupted save.

## Show current agent activity

In a project with the Nexus integration enabled, use Add a plugin to include `lens.nexus`. In Find a component, type `:::lens.plugins.nexus` and press Enter when Agent activity is the only match. This inserts the block below.

```markdown
:::lens.plugins.nexus.agent-activity
version: 1
period: now
state: all
limit: 5
:::
```

Choose all, online, working, waiting or idle and a row limit from 1 to 20. The project comes from the open document. This is a live snapshot. The component cannot supply a 24-hour history. Previewing source does not contact the provider.

## Create a page-local component

Open the [Handoff example](starters/handoff.md) in source view. One definition appears before two uses. Each use supplies its own agent and task. The progress indicator reads the current page’s stage list. Change a value in the source to see the result in preview.

Pin version 1, use `source="page"`, and declare one to eight lowercase input names. Compose up to eight BottomLine or StageTrack entries. Supply each input as plain text in double quotes. Input values never become code or Markdown.

To share the composition, paste its definition and sample use into Make a component and save it for review. Templates approves one exact source revision. The shared picker checks that revision again before insertion. Changing the shared source invalidates its approval.

### Preview and fallbacks when a component is missing or disabled

- **Preview:** Source preview renders built-in `NerveCenter.*` tags and page-local `<Local>` tags offline without contacting plugins or external services. Live plugin blocks (`:::lens.plugins.<plugin>.<component>`) show a static placeholder in source preview and hydrate only in the live reader when the plugin is enabled.
- **Missing or disabled plugin:** If a page cites a plugin component whose plugin is uninstalled, disabled, or omitted from the `plugins:` header, Lens renders a calm unavailable notice in place of the block and keeps the rest of the page readable. Always put the key conclusion in plain Markdown above or beside any custom component so the page still makes sense if the component is unavailable.

## Add a new section or collection to a project's Nerve Center

A Nerve Center **section** (such as Plans, Specs, Briefs, Reports, Documents, Decisions, or RCAs) is a Directory view defined per project in `sections.json` — not a new folder on disk. Add a new section only when a recurring group of pages deserves its own entry in the Nerve Center sidebar and Directory (for example, `Runbooks` or `Releases`).

- **Naming:** Pick a short, plain plural label in sentence case (up to 60 characters, such as `Runbooks`) and a matching lowercase kebab-case ID (`runbooks`).
- **Storage folder:** Each section maps to one existing storage folder (`plans`, `docs`, or `reports`) and an optional default template.
- **Routing a page into the section:** Add `section: <section-id>` to the page's front matter. Lens automatically lists the page under that section in the Directory and sidebar.

Example — adding a `Runbooks` section and placing a page in it:

```yaml
---
title: Deploy a new release
section: runbooks
status: active
author: reviewer
date: 2026-12-15
plugins: []
---

# Deploy a new release

## What it is

Step-by-step checks before and after publishing a release.
```

## Reference commits

Cite a Git commit with a canonical link or shorthand so Lens draws an openable commit chip that opens a read-only commit details and diff overlay:

- Canonical link: `[fix commit](lens://project/<project_id>/commit/<sha>)`
- With repository qualifier (for multi-repo projects): `[fix commit](lens://project/<project_id>/commit/<repo>/<sha>)`
- Shorthand inside a project surface: `commit:<sha>` or `commit:<repo>@<sha>`

The page checker validates commit link syntax and verifies that referenced commits resolve in the project's linked repositories when saving.

## Reference functions and symbols

Cite a function, class, type, or method with a canonical symbol link or shorthand so Lens renders an openable chip that jumps straight to its definition line in Files:

- Canonical link: `[openFileInApp](lens://project/<project_id>/symbol/<name>)`
- With repository qualifier: `[openFileInApp](lens://project/<project_id>/symbol/<repo>/<name>)`
- Pinned to a file path: `[openFileInApp](lens://project/<project_id>/symbol/<path>#<name>)`
- Shorthand inside a project surface: `symbol:<name>`, `symbol:<repo>@<name>`, or `symbol:<path>#<name>`

The page checker validates symbol link syntax and verifies that referenced symbols resolve in the project's linked repositories on save.
