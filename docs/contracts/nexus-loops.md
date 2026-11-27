# Nexus loops

The Lens Nexus plugin owns the manifests, controls and scheduler selection for local reminders, scripts and watchers. Its dashboard and rail open the global list. Its expanded project integration renders the same list for one project. A loop created from that tab stores the project's ID. A loop without a project also appears when its target matches a resolved agent or channel linked to the local Nexus Gateway. An explicit project assignment takes precedence.

## Scheduling and delivery

- Each managed loop has an immutable identity and registered Nexus source. The manifest stores its name, kind, target, delivery mode, calendar or always-on setting, message or command, creator, project and scheduler. The default state directory is `~/.local/state/nexus-loops`. The plugin resolves it beneath `XDG_STATE_HOME` when set.
- On Linux with a working systemd user manager, the plugin installs a private runner and an owned user service. Scheduled loops also get a user timer. Always-on watchers restart through their service. Editing, switching, running or deleting a loop acts on that manifest's scheduler. Losing access to systemd leaves its existing units under systemd ownership.
- The portable fallback runs in a companion attached to the Nexus daemon's boot lifetime. Its scheduler keeps next runs, requests and bounded history locally. The companion has one execution owner per state directory. An offline companion is visible in Lens. Its setup and rollback belong to the operator. macOS LaunchAgents and Windows Task Scheduler are reserved native adapters.
- A reminder publishes the entered message. A script publishes its completion or failure. Each complete output line of a watcher signals a change. Quiet publishes to the loop's source topic. Wake also calls `nexus notify --target … --source …`. Delivery and subscriptions follow current Nexus semantics.
- The inspector reports scheduler evidence. Native history comes from systemd lifecycle records in the user journal. Fallback history comes from the companion. Neither projection copies arbitrary process output or credentials. Failure or overdue schedule evidence can put a loop in Needs attention.

## Machine discovery

The plugin reads user timers, services and crontab entries that invoke Nexus directly or through recognizable local wrappers. Found jobs have separate identities. Their details, status and available lifecycle history are read-only. Cron supplies schedule information with no per-job run journal. Adopt is reserved for a later migration. All mutation commands require a plugin-owned identity. Opening either page only reads state.

New wake-target suggestions require a currently connected Gateway and its
current roster epoch, with no current member/thread read failure. Cached
names retained during an outage remain display evidence only. Project local
job matching continues to use its stored linked-target/source scope so an
outage does not hide managed jobs. The editor receives current wake choices
separately from that list scope; reconnect repopulates choices once proved.

The global local-job view keeps its editor/filter identity when remote
suggestions disappear or return. A same-Gateway outage and recovery may update
suggestions but never discard an unsaved local reminder. Project views retain
their existing project/source identity boundary.

Project-scoped Loops views also surface unscoped global managed loops (`project: null`)
and machine-discovered jobs excluded by the project filter inside a **Global**
collapsible section. That section starts folded by default with its item count
visible, never includes loops explicitly assigned to another project, persists
fold choices per scope in browser storage (flushed on toggle, with in-memory
fallback when storage is unavailable or corrupt), and temporarily reveals
matching rows while an active filter is applied.
