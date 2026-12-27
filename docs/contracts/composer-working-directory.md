# Composer working-directory display

The generic `ChatComposerContract.workingDirectory` seat is optional and
read-only. Adapters provide `{ path, status: "reported" | "unavailable" }`;
omission also covers a new session waiting for its first reported folder.
The first Send shows the launch project row immediately. Nexus adds the folder only when reported. A later outage
retains the unavailable state without guessing a folder.

- The shared composer renders the supplied folder below its input, using the
  same row/chip geometry as native project scope. Native project selection is
  unchanged; plugin conversations never read the selected native session.
- A reported path displays as `../../<folder>` with the complete original path
  on hover and in its accessible description. POSIX/Windows roots remain roots.
  The prefix is visual abbreviation, not an executable relative path.
- Blank or unavailable evidence renders `Folder unavailable`; retained stale
  paths are not presented as current. No selected-project/home-directory guess.
- The adapter owns exact session identity and freshness. Nexus supplies only
  its exact bound runtime's ready snapshot while connected; thread/DM omit it.
- This reports the runtime's working folder. It does not promise observation
  of every tool-shell `cd`, grant execution authority, or change routing/cwd.
- ChatPanel reserves the existing status-row height when there is a composer
  and no footer contract, keeping the same baseline without fake status data.

Gates: `ComposerWorkingDirectory.test.tsx`,
`ChatPanel.composerAlignment.test.tsx`, Nexus `composerWorkingDirectory.test.ts`
and its chat-contract pass-through tests.
