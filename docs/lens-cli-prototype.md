# Lens CLI prototype (T-1171)

The `egregore-lens` Python package declares the `lens` console command. This
prototype preserves the interim command set. T-1064 owns the eventual CLI UX;
T-1108 owns verified Nexus identity. `--who`/`LENS_WHO` are attribution, not
credentials or grants.

```text
lens [--home PATH] projects ticket list [--assignee NAME] [--status STATE] [--limit N] [--all]
lens [--home PATH] projects ticket show T-123 [--updates N]
lens [--home PATH] projects ticket search "words" [--all] [--limit N]
lens [--home PATH] projects ticket update T-123 "one line" [--kind note|started|sent_to_review|held|passed|shipped|blocked] --who NAME
lens [--home PATH] projects ticket status T-123 STATE --who NAME
lens [--home PATH] projects ticket describe T-123 --who NAME < description.txt
lens [--home PATH] projects ticket title T-123 "New title" --who NAME
lens [--home PATH] projects ticket assign T-123 AGENT --who NAME
lens [--home PATH] projects ticket link T-123 relates_to T-456 --who NAME
lens [--home PATH] projects ticket create --title "New work" [--assignee NAME] [--priority medium] [--status todo] [--label LABEL] [--force] --who NAME < description.txt
lens [--home PATH] projects thread history T-123/TH-4
lens [--home PATH] projects thread reply T-123/TH-4 --who NAME < reply.txt
```

Without `--home`, the normal Lens data-home resolver applies. The running
Electron Lens must expose its local CDP endpoint (default loopback port 9463;
`LENS_CDP_URL` may name another loopback HTTP origin) and the T-1171 IPC methods.
This prototype requires the running app for reads as well as writes. It does
not open SQLite or silently switch to an offline writer.

Before board access, the command finds exactly one app whose host-derived
`projects.cli_context.profile_binding` matches the requested home and OS user.
Missing, incompatible, wrong-profile and ambiguous apps fail before writes.
A bounded connection/request timeout, disconnect or IPC exception fails the
command; a mutation with uncertain outcome is never retried automatically.
Check the ticket before submitting a new attempt. This is the existing trusted
same-user CDP transport, not a remotely exposed API.

Status, description, title and assignment use the canonical board writer with
its observed timestamp/project preconditions and an authored atomic note.
Updates use the canonical update verb (500 characters after whitespace
normalization); links persist `created_by`; creation persists `origin.id`.
Agent replies use the existing `local_script` provenance and lifecycle rules,
not user authorship or a provider credential. Each write has one named CLI
handler, ready for a later typed event adapter; no event bus is introduced here.

Creation intentionally retains the interim prototype's project default copied
from T-1170; it fails if that template is absent. Duplicate checking searches
title/description first, shows candidates and refuses likely matches unless
`--force`. This heuristic is not a uniqueness guarantee. Link kinds are those
of the existing board domain (`relates_to`, `blocks`/`blocked_by`,
`duplicates`/`duplicated_by`, `causes`/`caused_by`); the interim help's unsupported
`follow_up_of` fails instead of inventing semantics.

Descriptions replace current scope; progress belongs in updates. This source
change does not replace an already installed `lens` command or restart Lens.
