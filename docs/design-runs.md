# Publishing a design run

A design run keeps one design effort behind one link. Directions (A, B, C) and their revisions (C1, C2, C3) live in one folder.
Operator reviews the run in Mock-ups, compares and branches it there, and approves an exact revision.
The contract is C47 R in `docs/contracts/mockups-pane.md`. This guide covers what an author does.

## 1. Lay out your sources

Write each revision into its own source folder. Each screen in each state and viewport is one HTML file, and the folder's CSS, images and scripts sit beside those files.

```
drafts/
  a1/  home.html  home-phone.html  style.css
  b1/  home.html  home-phone.html  style.css
  c1/  home.html  home-phone.html  style.css
```

Rules:
- Entries are `.html` or `.htm`. Every file is at most 16 MiB, and a revision is at most 64 MiB.
- Paths are relative. They can't be absolute, contain `..`, be hidden or be symlinks that leave the folder.
- Name a board's file however you like. Lens takes lineage from `parent` alone, never from a file name.

## 2. Create the run

Lens copies your sources into `<run>/revisions/<id>/`. A request is JSON, and `source` paths are relative to the request file's folder.

```json
{
  "expectedGeneration": 0,
  "id": "nexus-redesign",
  "title": "Nexus redesign",
  "ticket": "",
  "screens": [{ "id": "home", "label": "Home", "icon": "Home", "states": [{ "id": "default", "label": "Filled" }] }],
  "viewports": [
    { "id": "desktop", "kind": "desktop", "width": 1360, "height": 850 },
    { "id": "phone", "kind": "phone", "width": 390, "height": 844 }
  ],
  "directions": [
    { "id": "horizon", "letter": "A", "name": "Horizon" },
    { "id": "obsidian", "letter": "B", "name": "Obsidian" },
    { "id": "signals", "letter": "C", "name": "Signals" }
  ],
  "revisions": [
    { "id": "a1", "label": "A1", "direction": "horizon", "title": "Landscape", "parent": null, "source": "drafts/a1",
      "boards": [
        { "screen": "home", "state": "default", "viewport": "desktop", "entry": "home.html" },
        { "screen": "home", "state": "default", "viewport": "phone", "entry": "home-phone.html" }
      ] }
  ],
  "default": { "revision": "a1", "screen": "home", "state": "default", "viewport": "desktop" }
}
```

Add `b1` and `c1` to `revisions` in the same way. A screen with more than one state lists every state, and each revision has one board per screen, state and viewport:

```json
{ "id": "accounts", "label": "Accounts", "icon": "Wallet",
  "states": [{ "id": "default", "label": "Filled" }, { "id": "empty", "label": "Empty" }] }
...
"boards": [
  { "screen": "accounts", "state": "default", "viewport": "desktop", "entry": "accounts.html" },
  { "screen": "accounts", "state": "empty",   "viewport": "desktop", "entry": "accounts-empty.html" },
  { "screen": "accounts", "state": "default", "viewport": "phone",   "entry": "accounts-phone.html" },
  { "screen": "accounts", "state": "empty",   "viewport": "phone",   "entry": "accounts-empty-phone.html" }
]
```

Required fields are `expectedGeneration`, the run's `title`, `screens`, `viewports` and `default` on the first publish, and every revision's `id`, `label`, `direction`, `title`, `source` and `boards`. `ticket`, a screen's `icon`, and a revision's `parent` and `references` are optional.
Ids are letters, digits, `.`, `_` and `-` (up to 64 characters). A revision label is up to 12 characters. It need not follow the A1 pattern, but Mock-ups reads best when it does. Titles, names and other labels are up to 120 characters, and Mock-ups truncates long ones.
Screen icons come from a fixed set: Home, Users, Hash, Bell, Wallet, Clock, LayoutTemplate, Settings, Search, Inbox, MessageSquare, FileText, Folder, Calendar, ChartBar and User.

```
lens-cmd mockups publish <project>/mockups/nexus-redesign-mockups request.json
lens-cmd mockups check   <project>/mockups/nexus-redesign-mockups
```

`lens-cmd mockups` ships with Lens builds that include design runs.
`publish` creates the run folder if it doesn't exist and prints `{"ok": true, "generation": 1, ...}`. `check` validates every file hash and prints the id, generation and revision labels. Put run folders where mock-ups already live, under a `mockups/` or `<topic>-mockups/` folder of the project.

## 3. Add a revision or a branch

Read the current `generation` from `check` and publish only what is new. Fields you leave out, such as `default`, keep their current value:

```json
{
  "expectedGeneration": 1,
  "revisions": [
    { "id": "c2", "label": "C2", "direction": "signals", "title": "Agent cards", "parent": "c1",
      "references": ["a1"], "source": "drafts/c2",
      "boards": [ { "screen": "home", "state": "default", "viewport": "desktop", "entry": "home.html" },
                  { "screen": "home", "state": "default", "viewport": "phone", "entry": "home-phone.html" } ] }
  ],
  "default": { "revision": "c2", "screen": "home", "state": "default", "viewport": "desktop" }
}
```

- `parent` is the one revision this one continues from. `references` names revisions you borrowed from, such as A's navigation, and creates no ancestry.
- For a new direction, add it to `directions` in the same request (`{ "id": "quiet", "letter": "D", "name": "Quiet rail" }`) and give its first revision a `parent`.
- Operator can also branch from inside Mock-ups (Branch from C2). That creates the direction for you.

## 4. When publish refuses

| Code | Meaning | What to do |
|---|---|---|
| `stale_generation`, `concurrent_write` | Someone published after you read the run, or is publishing now. | Run `check`, then publish again with the new generation. |
| `changed_revision` | That revision id already exists with other bytes. | Revisions are immutable. Publish a new id (C4). |
| `invalid_request`, `invalid_field`, `invalid_id`, `duplicate_id`, `cycle`, `unknown_parent`, `unknown_reference`, `missing_default` | The request is inconsistent. | Fix the request. Nothing was written. |
| `unsafe_path`, `missing_file`, `too_large`, `unsupported_format` | A source file is out of bounds. | Fix the source folder. |

Publishing the same request twice is harmless, because the second publish reports `"unchanged": true`. This holds even when the retry still carries the generation you read before your own publish advanced it. A publish that fails or is interrupted leaves the previous generation in place.

## 5. Share the link

The run's link is its manifest: `<run>/design-run.json`. Post that path (or the folder) in chat or on the ticket, and Mock-ups opens the run.
Exact links add a fragment: `design-run.json#rev=c2&screen=home&state=default&viewport=phone`.
The link never changes as revisions arrive, and Operator sees "C3 published" without being moved off the board he is reviewing.

Notes, text edits and the approval belong to Lens. Don't write them into the run folder.

## 6. Rollback

The run reader is the experimental setting `designRuns`, stored in `lens.experimental.v1` and on by default.
When it's off, Mock-ups doesn't read `design-run.json`. Every board file (`revisions/<id>/<entry>`) opens in ordinary file review with its own notes and review versions.
Turning it on again restores the run view. Rollback deletes nothing: the manifests, the `.design-run/generation-*.json` history, the revision files, the review threads and the approval evidence on the ticket all stay.
Folders without `design-run.json` (index.html, menu.html, `.mockup-owner`, `-v2` siblings) never change.

## A plain folder

A folder of HTML pages needs no run. `page.html`, `page-v2.html`, `page-v3.html` are one direction. To name
things and to join directions on the canvas, add a `versions.json` beside the pages:

```json
{
  "directions": { "opening-camera": "Camera" },
  "versions": {
    "opening-camera-v1.html": { "says": "Focus and twist, then a snap.", "from": "opening-marks-v2.html" },
    "opening-camera-v2.html": { "says": "The light lingers." }
  }
}
```

- `directions`: a page's file name without its version, and the name to show.
- `says`: one short line, what changed in this version.
- `from`: the page this version grew from. Only needed when that is not the version before it.

Every part is optional. A part Lens cannot read, a page that is not there and a loop are left out.
