# Architecture

Egregore Lens is an Electron desktop application over Nexus. Lens owns the
screens, the projects and their rules. Nexus owns the agents: who they are,
how they run, and how messages reach them. Lens never starts or talks to an
agent past Nexus, because identity, delivery and recovery would then exist
twice.

```mermaid
flowchart LR
  Renderer["Renderer\nsrc/app, src/ui, plugins/*/ui"] <-->|"preload.cjs, allow-listed IPC"| Main["Electron main\nelectron/main.cjs"]
  Main --> Host["TypeScript host\nsrc/host"]
  Main --> Python["Python host, being retired\nsrc-tauri/src-python/lens"]
  Main <-->|"lens-bridge.sock"| Bridge["Lens bridge\na Nexus plugin"]
  Python <-->|"HTTP"| Gateway["Nexus Gateway"]
  Bridge <--> Nexus["Nexus daemon"]
  Gateway <--> Nexus
```

## The parts

| Part | Where | What it is for |
| --- | --- | --- |
| Electron main | `electron/main.cjs` | Windows, menus, terminals, file watching, starting and watching Nexus. The only part with rights on the computer. |
| Renderer | `src/app`, `src/ui`, `plugins/*/ui` | Everything one sees. It has no rights of its own and reaches the main process only through the list in `electron/preload.cjs`, so content in a window cannot do more than that list allows. |
| TypeScript host | `src/host` | Projects, settings, comments, files and search without a screen. New work goes here. |
| Python host | `src-tauri/src-python/lens` | The former backend. It still runs by default and is replaced one domain at a time. The folder keeps the name of the shell before Electron; there is no Tauri any more. |
| Lens bridge | a plugin in Nexus, `lens-bridge.sock` | Passes requests and events between Lens and Nexus on this computer. It stores and forwards; the rules stay in Lens. |
| Plugins | `plugins/` | Nexus screens, Action Board, changes, slides, video. A plugin brings its screens and its own data and can be switched off. |

## Two paths to Nexus

Work on this computer goes over the bridge. The Gateway is for what comes from
outside: phones, linked computers, remote access.

The move is not finished. The chat (agents, history, sending) uses the bridge;
see `plugins/lens.nexus/ui/bridgeSwitches.ts` for its state. Much of
`plugins/lens.nexus/lens_nexus_plugin` still asks the Gateway. Do not add a new
local call to the Gateway: when it is stopped, everything on this computer has
to go on working.

## Leaving Python

Each domain has a build switch in `electron/coreFeatureSwitches.cjs`. While the
switch is off, Python owns the data; when it is on, the TypeScript host takes
the data over once into `lens.db` and Python no longer writes. The old files
stay untouched, so going back to an earlier version keeps working.

## Rules that hold the parts together

- **One owner for each kind of data.** Screens show it and ask for changes;
  they never keep a second truth.
- **Events, no polling.** Whoever knows a change tells it.
- **Use the adapter that exists.** The runtime contract, the bridge, the token
  registry and the shared components are there so that a special case is solved
  once. A direct call past them works today and breaks with the next change.
- **Layout holds structure only.** `src/ui/workbench` knows panes, tabs and
  rails, never what a feature shows in them.
- **What a program of an agent does differently** is solved in its harness in
  Nexus, not in Lens.

## Where to go on

- [Contracts](contracts/00-index.md): which part promises what to which.
- [AGENTS.md](../AGENTS.md): the rules for writing code, and the commands.
- [Branching and builds](branching-and-builds.md).

This page was last checked against Lens 0.1.20. A change that alters one of the
parts above changes this page in the same pull request.
