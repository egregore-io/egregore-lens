# Profiles And Scaffold Marketplace Refactor Plan

Status: planned  
Prototype reference: `internal/prototypes/profile-scaffold-sections.html`

## Goal

Refactor the current profile/scaffold UI into a marketplace-style catalog that matches the prototype shape:

- Agent profiles are shown first.
- Scaffold profiles are shown below agent profiles.
- Built-in scaffolds are not a top-level catalog section.
- Selecting an agent profile opens the agent profile editor.
- Selecting a scaffold profile opens a scaffold profile bundle page.
- Selecting a scaffold inside a scaffold profile opens that scaffold's config page.

This should replace the current confusing "try/attach/remove" scaffold UI.

## Product Rules

### Active Profile Semantics

There is no separate visible "Current" section.

The active marker belongs to a saved agent profile only while the running chat configuration still matches that profile.

If the user changes the running chat configuration so it diverges from any saved profile, no saved profile should show as active.

Do not model "Current" as a separate profile card in this catalog.

### Saved Profiles

Agent profiles are saved configurations:

- provider
- model
- API mode
- thinking budget / agent settings
- scaffold profile
- instructions

Clicking an agent profile opens an editing page for that saved profile.

Use the current profile editor card/row UI as much as possible. The new work is mainly the list/catalog shell and navigation shape, not a total redesign of the editor form.

### Scaffold Profiles

Scaffold profiles are saved bundles of scaffolds and scaffold-specific config.

Clicking a scaffold profile opens a scaffold profile page, not a single scaffold config page.

The scaffold profile page should show:

- a header with the scaffold profile name
- an "Included scaffolds" icon grid/list
- available scaffold sections below it, grouped by category
- `+` affordances for scaffolds that can be added to that scaffold profile

Clicking an included scaffold opens its config page for that scaffold profile.

### Built-In Scaffolds

Built-in scaffolds live in Lens.

Do not show "Remove from Lens" for built-in scaffolds.

Do not show "Try in chat".

Do not show "Attach in chat" as a top-level scaffold detail action.

Attachment is profile membership:

- A scaffold can be added to a scaffold profile.
- A scaffold can be configured within a scaffold profile.
- Built-in installation/removal is not part of this flow.

## Current Prototype Shape

The prototype currently demonstrates this flow:

1. `Profiles` catalog page
2. `Agent profiles` section at the top
3. `Scaffold profiles` section below
4. Click `Claude Code` or another agent profile to open the profile editor
5. Click `Default scaffolds` or another scaffold profile to open scaffold profile bundle page
6. Click a scaffold icon/tile to open scaffold config page

The prototype intentionally keeps breadcrumb separators, but removes trailing chevrons from list rows.

## Implementation Checklist

- [ ] Confirm whether `MarketplacePage` should become the permanent Profiles page or be split into `ProfilesPage` plus a smaller scaffold marketplace component.
- [ ] Preserve the existing `plugins` page behavior.
- [ ] Make the `profiles` page render the marketplace-style profile catalog.
- [ ] Remove the old tabbed `Plugins / Scaffolds` header from the profiles experience.
- [ ] Render `Agent profiles` first.
- [ ] Render `Scaffold profiles` second.
- [ ] Remove the top-level `Builtins` scaffold section from this page.
- [ ] Remove all `Try in chat`, `Attach in chat`, and `Remove from Lens` copy/actions.
- [ ] Render the active marker only on a saved agent profile when the active runtime config matches that saved profile.
- [ ] If the runtime config has diverged, render no active marker.
- [ ] Clicking an agent profile opens the existing profile editor UI for that profile.
- [ ] Keep the editor layout close to the existing settings card/row design.
- [ ] Clicking a scaffold profile opens the scaffold profile bundle page.
- [ ] Scaffold profile page renders included scaffolds as icon tiles.
- [ ] Scaffold profile page renders available built-in scaffolds below, grouped by category.
- [ ] `+` on an available scaffold adds it to the selected scaffold profile.
- [ ] Clicking an included scaffold opens the scaffold config page.
- [ ] Clicking an available scaffold may either add it first, then open config, or open config with an explicit add/save path. Pick one and make it visually clear.
- [ ] Scaffold config page edits `scaffold_configs[scaffoldId]` for the selected scaffold profile.
- [ ] Saving a scaffold profile persists via `saveScaffoldProfileBundle`.
- [ ] If editing the scaffold profile used by the active agent profile, decide whether to also call `saveCurrentScaffoldProfileBundle`. Do this only when the change is intended to affect the running active config.
- [ ] Run `npm run build`.
- [ ] Manually test navigation: catalog -> agent editor -> back, catalog -> scaffold profile -> scaffold config -> back.

## Suggested Component Shape

Keep the first pass conservative:

- `MarketplacePage`
  - fetches profiles, scaffold profiles, scaffolds, schemas
  - owns view state
- `ProfilesCatalog`
  - renders agent profile and scaffold profile sections
- `CatalogSection`
  - section title, subtitle, optional filter/action
- `ProfileCatalogRow`
  - icon, name, summary, optional active pill
- `ScaffoldProfileCatalogRow`
  - icon, name, scaffold summary
- `AgentProfileEditor`
  - reuse existing settings form structure
- `ScaffoldProfileEditor`
  - bundle page with included icon grid and available sections
- `ScaffoldConfigEditor`
  - current scaffold settings form

Avoid over-abstracting until the first implementation works.

## Data Notes

Useful existing IPC/types:

- `listProfiles()`
- `getProfile(profile_id)`
- `saveProfileBundle(bundle)`
- `getActiveProfile()`
- `listScaffoldProfiles()`
- `getScaffoldProfile(profile_id)`
- `saveScaffoldProfileBundle(bundle)`
- `saveCurrentScaffoldProfileBundle(bundle)`
- `listScaffolds()`
- `getScaffoldSchemas()`

The active marker should likely compare the active runtime profile against saved profile data. In the simplest first pass, mark `profile.id === activeProfile.profile_id`. Later, if the backend can expose a "dirty/diverged from profile" flag, use that to clear the active marker when the runtime config changes.

## Visual Notes

Match the prototype:

- page title: `Profiles`
- dark marketplace list
- category sections with thin divider line
- two-column rows on desktop
- rows have icon, title, summary, optional active/built-in pill
- no trailing chevrons
- keep `+` buttons for new/add actions
- scaffold profile included items are icon tiles
- scaffold config page keeps the current card/row settings style

## Things Not To Do

- Do not create a separate visible `Current` card/section.
- Do not make saved profile editing implicitly mutate an unrelated current config concept.
- Do not present built-ins as removable from Lens.
- Do not keep old generated scaffold examples like "Use Task List while working through this task".
- Do not hide scaffold profile configuration inside the agent profile editor only; scaffold profiles need their own page.

