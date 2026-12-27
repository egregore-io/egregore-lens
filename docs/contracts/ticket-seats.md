# Places for plugins on a ticket

A plugin may add to a ticket what the Action Board does not know: a tab, a mark
on that tab and a strip on the ticket's card. The board knows places, never what
stands in them. It holds no data for them.

## Declaring one

A `contributes.surfaces[]` entry with `"listed": false` and `"seat"`:

- `ticket-tab`: a tab of its own beside Comments, Updates and Details, named by
  the surface's `label`. Its content is mounted only while the tab is open.
- `ticket-mark`: drawn on that tab, for example while something runs.
- `ticket-card`: on each card that is drawn, for example a strip.

The surface is bound like any other (`ctx.surfaces.bind`). `params` carry
`itemId`, `ticket` (`T-n` or null), `projectId` (or null) and `open(target,
from?)`. `open` takes the absolute path of a file or a Lens link to a commit,
the kinds a ticket opens itself, and answers false for everything else. It is
never a command.

`"showsNotes"` on a `ticket-tab` names forms of ticket notes, with `*` for any
text, that the plugin shows itself. While the plugin has its place, Updates and
the latest update on cards leave them out (`without` of
`projects.action_item_updates_list`). They stay stored and count as before. The
plugin reads them with `projects.action_item_notes_matching`.

## Coming and going

A place is there while the plugin and every plugin in its `requires` is on.
Otherwise the tab, the mark, the strip and the hiding of notes are gone at once;
an open tab falls back to the page's first part. A plugin that fails says so in
its tab only.

`lens.projects` has no manifest yet, so it cannot be named in `requires`: the
plugin registry would call it missing and refuse to enable the plugin. A plugin
that needs a project takes `projectId: null` as "there is none" and leaves the
part out.

The window tells Python which plugins are off (`plugins.off_set`). Their agent
tools then answer as if they were not there (`set_plugins_off`).

## The Activity plugin

`plugins/lens.activity` fills all three places. It declares only
`lens.action-board`; without a project or a linked repository its Commits part
is not there.

- **Entries** live in the plugin's own store (`BackendHost.data`, store
  `entries`): one per ticket, source, kind and key, changed in place. States are
  `running | not_run | passed | failed`. An entry never goes back: running may
  become anything, not_run may still become passed or failed, those two are
  final. The same message twice changes nothing and returns the stored entry,
  which is the writer's proof. Work that never said how it ended reads as
  not_run after 24 hours.
- **Who writes** is what the host proved (`PluginToolCaller`), never a field of
  the message. Only that agent, or whoever has the `writeKey` it gave with the
  first call, may change the entry. The key is stored hashed and never returned.
- **Doors:** agent tools `activity__list` and `activity__set` (MCP), the same
  two over the local socket (`plugins.tool_invoke`, `lens-cmd activity
  show|set`), and `activity.strips | entries | commits` for the plugin's screens.
  `strips` is one small record per ticket; entries come in pages when a tab is
  opened.
- **Live:** `lens.activity/entries` carries the changed entry and the ticket's
  strip. No polling and no timer; a gap reads again.
- **Former pairs of notes** ("Build started", "Build finished") are read as one
  entry per run number and never changed.
- **Commits** are read when the tab opens and after an entry of that ticket
  changed: at most 200, 3 seconds per git call, all local branches, no merges, no
  fetch. A commit belongs to the ticket when its message names it as a whole
  word, or when it stands only on branches named after it. The same author time
  and message on several branches is one change. The author is not shown: the
  name in a commit does not say which agent made it.
