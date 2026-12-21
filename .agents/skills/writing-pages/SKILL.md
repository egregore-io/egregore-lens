---
name: writing-pages
description: Writing standards, page checker rules, live Decision cards, responsive HTML blocks, custom components, and save/rename commands for Nerve Center pages (plans, reports, and documents).
---

# Writing Nerve Center pages

Use this skill whenever you draft, edit, check, save, or rename a Nerve Center plan, report, or document.

## Enforced rules (checker errors — save refused until fixed)

1. **Titles:** Sentence case, plain words, max 60 characters. No ticket or decision IDs (`T-123`, `D-88`), no em-dashes (`—`), no ampersands (`&`), no leading dates or page types (`RCA:`, `Report:`, `Plan:`). Put ticket IDs, dates, and page types in front matter.
2. **Generated file names:** Never choose file names by hand. Omit the slug on `--create-only` saves and on `--title` renames so Lens generates the lowercase ASCII kebab-case slug from the title (max 60 chars, unique per folder). Renames leave a redirect from the old link automatically.
3. **One title source:** Front matter `title:` and the leading `# ` heading must match (or omit the duplicate `# ` heading).
4. **Headings:** Sentence case on all `##` and `###` headings. No inline code spans and no raw tags (`<D-88>`) in headings.
5. **References and plain prose:** Keep body paragraphs in plain language with at most 3 inline code spans per paragraph. Move file paths, symbols, commands, and field names into clickable references or a closing `## Technical details` section. Never use `file://` or host paths (`/home/...`, `~/.local/...`) in prose — use `lens://project/<id>/<kind>/<slug>` for Nerve Center pages and workspace-relative paths for repository files.
6. **Live Decision cards:** Questions for the operator inside a plan must use `<Decision id="D-nnn" />` on its own line (with `plugins: [action-board]`), never plain Markdown A/B questions. Every Board decision citing a plan or doc must use `lens://project/<id>/<kind>/<slug>`.

## Advisory guidance (checker hints — never blocks save)

- **Suggested sections (adapt freely):**
  - Report: `## Summary`, `## Findings`, `## Evidence`, `## What's next`
  - Plan: `## Goal`, `## Approach`, `## Steps`, `## Open questions`
  - Document: `## What it is`, `## How to use it`, `## Details`
- **Plain paragraphs:** Conclusion first, then why. Short sentences, plain words, define terms once, no filler.
- **Responsive HTML blocks:** Use a top-level `html-lens` fence for filterable tables, visual comparisons, expandable rows, and inline SVG diagrams (no scripts; Lens manages `data-lens-search` and `data-lens-filter`). See `docs/nerve-center/README.md` (`Add a responsive HTML block`).
- **New sections:** Add a section via `projects.project_section_add` only for recurring collections; route pages into it via `section: <id>` in front matter.
- **Custom components:** Use built-in `NerveCenter.*` tags, plugin blocks (`:::lens.plugins.<plugin>.<component>` with `version: 1` and declared `plugins:`), or page-local `<PageComponent>`/`<Local>`. Always keep key takeaways in plain Markdown so the page stays readable if a plugin is disabled.

## Standard workflow

```sh
# 1. Check before saving (errors exit 1; hints print and exit 0)
scripts/lens-cli projects page check draft.md

# 2. Create a new page (omit slug; Lens generates it from title)
scripts/lens-cli projects page save "$PROJECT_ID" plans --create-only --who "$AUTHOR" < draft.md

# 3. Update an existing page safely
scripts/lens-cli projects page save "$PROJECT_ID" plans "$SLUG" --expected-sha256 "$BASE_SHA" --who "$AUTHOR" < draft.md

# 4. Rename a page (omit new_slug; Lens regenerates it from --title and keeps a redirect)
scripts/lens-cli projects page rename "$PROJECT_ID" plans "$SLUG" --title "New clear title" --expected-sha256 "$BASE_SHA" --who "$AUTHOR"
```
