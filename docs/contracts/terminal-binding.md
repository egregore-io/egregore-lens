# TerminalBinding Contract - standard-contract spec

Status: 🟠 IN BUILD (2026-07-08)
Tracker row: C18 in ./00-index.md
Origin: Nexus needs a terminal harness viewer, but terminal rendering must be reusable in any pane or region. A pane binds to a durable, opaque terminal endpoint; the engine and provider are reached through Lens-owned seams so core never imports a terminal engine or names a Nexus endpoint.
> Hub: [00-index.md](./00-index.md)

## 0. Decision - what owns this seam

A terminal pane is a normal workbench surface carrying a durable
`TerminalPaneBinding`. It is not the `shell` scaffold and not a rail.
`TerminalPaneBinding` names an opaque provider-owned endpoint; core carries,
persists, dedupes, and passes it through but never enumerates provider ids or
reads endpoint contents.

The first Nexus PTY viewer slice opens the terminal as a normal navigable main
surface. Later rail or bottom placement must reuse the same pane contract rather
than inventing a terminal-specific rail or dock.

The terminal engine for C18 is `libghostty-vt` through the Lens
`TerminalEngineAdapter`. Lens owns the pane, provider registry, endpoint
lifecycle, local Electron PTY host bridge, optional local daemon bridges, and
rendering host.

It is distinct from C17 `ContextScopeBinding` (execution/read context) and C13
`ChatPaneBinding` (chat identity). A terminal binding is not chat identity,
routing, tab/nav title identity, or context scope.

## 1. Binding shape

```ts
type TerminalEndpointRef = Readonly<{
  providerId: string;   // namespace-shaped, opaque; core never enumerates it
  endpointId: string;   // opaque provider data
  title?: string;
  writable?: boolean;   // input authority only
  resizePty?: boolean;  // explicit authority to mutate backing PTY rows/cols
  metadata?: JsonValue;  // durable JSON only
}>;

type TerminalPaneBinding = Readonly<{ endpoint: TerminalEndpointRef }>;
```

- `providerId` is namespace-shaped, for example
  `lens.plugins.<plugin>.terminal`.
- Identity is `providerId + endpointId` only. `title`, `writable`,
  `resizePty`, and `metadata` are descriptive/capability data and are never
  identity.
- `writable` is input authority only: keyboard/paste may be forwarded to the
  endpoint. It does not imply authority to resize the backing PTY.
- `resizePty` is the separate PTY geometry authority. Omitted means false:
  resizing the Lens pane changes the local viewport only.

## 2. Carrier law

- `terminalBinding` is carried by `SurfaceOpenInput` (C8 per-open),
  `SurfaceInstance` (C1 persisted optional structural state), and
  `WorkbenchPane`.
- Invalid `terminalBinding` fails loud at materialize and rehydrate. It is never
  silently stripped.
- `refreshOpenedSurface` assigns `terminalBinding` unconditionally, so a reused
  surface reopened without a terminal context clears its stale endpoint.
- Workbench dedupe compares terminal endpoint identity. Different endpoints are
  different terminal panes; reopening the same endpoint refocuses the existing
  pane.
- Pass-through copies `terminalBinding` through
  `surfaceOpenInputFromInstance`, `surfaceToPane`, split/float/dock movement,
  and plugin render props. It must not affect chat routing, context scope,
  picker provenance, or capability.
- A session's Shell tab is a transient projection of a running window-owned
  PTY. Its layout view is not persisted or restored; other terminal pane
  bindings (the Main shell included) retain the normal C18 persistence rules.

## 3. Navigation law

Opening a terminal in the main region is navigation-driven. Direct
`layout.openSurface({ kind: "terminal", regionAffinity: "main" })` is forbidden
because it bypasses the main-view provenance gate.

C18 therefore adds a terminal `ViewRef`:

- `viewRefKey` identity is endpoint `providerId + endpointId` only.
- `deriveViewState` can derive a terminal ref from the active main terminal
  surface.
- navigation effects realize terminal refs through the same nav-driven main
  surface door as other main views.
- Back/Forward must round-trip terminal refs without changing the endpoint.

## 4. Engine adapter

C18 standardizes the terminal pane API, not Ghostty's API. The adapter boundary
is:

- `write(bytes)` feeds PTY output into the VT engine.
- `onData(bytes)` emits encoded input bytes when the endpoint is writable.
- `onResize(cols, rows)` is optional and emits terminal geometry to the provider
  only when the endpoint explicitly declares `resizePty: true`.
- `onError(error)` is optional and reports a renderer failure to the owner so it
  can replace the engine and restore the view (§10).
- `snapshotText()` is test/debug-only.
- `dispose()` releases engine/provider resources.

`src/ui/terminal/engine/wtermGhosttyAdapter.ts` is the only module that imports
`@wterm/*`. It loads Ghostty WASM through an explicit Vite `?url` asset path so
dev and packaged Electron resolve the actual `.wasm` bytes instead of an HTML
SPA fallback.

The DOM renderer/core are pinned together at `@wterm` 0.3.4. Its Ghostty
serializer ignores reused render-state styles for default-style cells, so
erase/replacement cannot resurrect an old underline, inverse fill or color.
Cell width/grapheme metadata reaches the renderer instead of painting wide
continuation cells as extra spaces. The Lens adapter uses the public core
dirty-row contract to invalidate the previous/current cursor rows when cursor
visibility changes without movement. Each terminal owns that render history;
Ghostty remains the sole VT state/parser owner.

`npm run test:terminal-render` checks actual WASM/DOM cell rendering in a
backend-free browser fixture: shortened thinking/tool rows, cursor visibility,
wide-cell geometry, rendition reset, fitted-row overflow and split UTF-8
batches. It runs in CI. Native evidence additionally replays captured read-only
agy/Claude output at the operator's UI size and native zoom; a capture never
grants input or backing-PTY resize authority.

## 5. Provider law

Terminal providers are plugin-owned and registered through the kernel terminal
plane:

- Plugins need `kernel:terminal` to receive `ctx.terminal`.
- Providers register once with a namespace-shaped id.
- `ctx.terminal.open(...)` creates a normal terminal surface carrying a
  `TerminalPaneBinding`.
- Missing providers or unsupported endpoints fail loud in the pane; they never
  produce a blank terminal.
- The built-in local Electron host provider uses the reserved local namespace
  `lens.plugins.local.terminal`. It is provider-backed like any other terminal
  endpoint; it is not a core special case in `TerminalPane`.
- `node-pty` is a required dependency for the local Electron host provider. If
  it is missing or not rebuilt for the Electron ABI, connect fails loud and the
  pane shows the error. The provider must not fall back to a fake byte stream.

The local Electron host provider uses:

- Electron main-process IPC verbs `terminalAttach`, `terminalInput`,
  `terminalResize`, `terminalDetach`, and `terminalClose`.
- A persistent main-process `PtySession` map keyed by opaque endpoint id.
- A bounded output ring replayed on attach, with live fan-out to every
  attached renderer.
- A profile contract ( L1). `terminalAttach` carries only
  `{endpointId, profile, cwd?, cols?, rows?}`; the renderer never names a
  program, argv or env, and any such fields are ignored by main.
  - `user-shell`: main runs the passwd login shell with `-l -i`. It is accepted
    only when the path and its real path are both listed in `/etc/shells` and
    the file is executable and not writable by group or others. `$SHELL` is
    never read.
  - `user-shell-import` (with `importToken`) is reserved for "Import from
    session" and refused until it lands.
  - `cwd` must be absolute and realpath to an existing folder the user can
    enter (it may be outside home). No `cwd` starts in the home folder; a bad
    `cwd` is refused, never moved to home.
- An env allowlist built by main, never `process.env`: HOME, USER, LOGNAME and
  SHELL from passwd; PATH (absolute entries only), LANG, `LC_*`, DISPLAY,
  WAYLAND_DISPLAY, XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS and SSH_AUTH_SOCK
  from main's desktop env; TERM=`xterm-256color` and COLORTERM=`truecolor`.
- Per-window endpoint binding. Only the main frame of a Lens workbench window
  may call the verbs. Each endpoint belongs to the webContents that created it;
  attach (and its replay), input, resize, detach and close from any other
  sender are refused, and a destroyed window's shells are killed.
- Main grants the owning window input and resize. `writable` and `resizePty`
  remain pane-side gates: a pane may restrict itself, never grant itself more.

The Nexus provider uses:

- `kernel:terminal` for provider registration/opening.
- `events:terminal` for the typed kernel event stream.
- `terminal_attach`, `terminal_input`, `terminal_resize`, and `terminal_detach`
  backend verbs.
- `nexus:terminal` native events are owned by the kernel event bridge, not by
  plugin code.

### Run a chat block in the operator terminal
A terminal is a tab ( story 3). An exact agent session gets its own user
Shell tab ("Sender · Shell") on the first explicit Shell or Run click, opened by
the ordinary tab open into the work area's bottom split; opening it again jumps
to its tab. The window also has one Main shell tab, not tied to a session (the
folderless local endpoint). The session endpoint is keyed by its runtime session
ID, namespaced by its source (Gateway, node and agent when linked), never by the
project folder or chat pane. The tab shows that session ID on hover. No Shell tab
follows the selected chat: selecting another chat does not start a Shell for it,
or write to, hide or stop another. Closing a Shell tab closes the view only (the
PTY keeps running and its session reopens it); "End shell" in the tab's menu stops
it. While its own Shell tab is in use, the chat that owns it stays the Shell
selection; a focused Brief for the exact main chat does not replace that chat as
the selection's owner; a focused right-rail chat can.
Run never spawns a command-only
terminal or targets the agent's terminal, the Gateway, or a foreground PTY job.

- Where Lens main cannot start a shell (Windows today), the window offers none: no Terminal in the
  new-pane menu, no Shell in chats and headers, no Run on a code block. Main says so
  (`lensElectron.localShells`, from `localShellsSupported`), and every such control asks
  `localShellsAvailable()`. An agent's own terminal does not depend on it.
- Explicit Shell and Run ask the current trusted workbench document's native host
  to prepare only that exact local user Shell. Passive selection,
  renderer recovery and layout restoration can only attach to an existing
  accepted PTY; the host refuses to create one on attach. No layout record
  grants creation. A cold preparation cannot attach or become warm until
  its originating visit accepts the exact preparation with the current
  startup-folder proof. Discard, document retirement, or expiry closes only
  that unaccepted PTY. A failed first start leaves no remembered cwd: an explicit
  retry re-reads the originating session's project or exact local session
  details. An existing Shell can be revealed without any startup lookup. For creation, use its
  verified project folder first; only a known projectless session or a
  project with no linked folder can fall back to the verified local session
  directory. A failed or retired read never grants home. No remote path is
  used as a local session directory. Check that a Shell tab can open before native
  preparation; refuse while a takeover holds the work area.
- Show **Run** only for a settled assistant message's explicitly shell-tagged
  code block in the chat surface. Markdown is data; it cannot declare a Run
  action, grant authority, or execute on render, stream, or replay.
- A trusted click is the only confirmation; there is no dialog or second
  Enter. The originating chat's selection and source are checked before
  submission. The qualified L1 workbench document needs a live attachment
  for the exact Shell tab that is shown and focused. During cold startup
  native returns without retaining a command; only the current tab visit
  can retry, and never on a replacement attachment. Closing or switching
  tabs cannot submit a waiting command or stop its PTY. A changed prompt,
  unfinished input or foreground job refuses.
- Explicit Shell or Run may transfer keyboard focus once to the exact
  mounted Shell tab. If the user moves focus first, a late mount must leave
  that newer focus alone. Passive reattachment never inherits the intent.
- The managed Zsh drawer integrates through the top-level line editor via a
  private socket, not terminal output strings or raw PTY paste. It submits
  the command once at its exact empty prompt. Native Zsh keeps its cwd
  and exports; explicitly Bash/POSIX fences use the validated local
  interpreter in that same tty. Unsupported shells still work normally but
  refuse assisted Run. No agent credentials, env or cwd are imported.
- Input goes straight to the PTY and is not recorded. Prompts are answered in
  that terminal, not in chat or a password form. Don't copy terminal output
  back to chat, tools or telemetry. The private prompt socket closes before
  child execution. A restored binding never runs a command.
- Verification: physical Shell click before Run; immediate execution with
  no dialog or Enter; distinct PTYs for sessions in the same folder; return
  to the original Shell; no-echo interactive input absent from chat and
  output. Also verify stale documents, duplicate submission, busy and
  dirty-editor refusals.

## 6. Local bridges

C18 does not depend on the Nexus gateway terminal endpoint. Provider
implementations attach to local PTY bridges behind the provider registry.

The built-in workbench terminal talks to an Electron main-process `node-pty`
host:

- Main owns the `node-pty` process and output ring; renderer reloads and pane
  remounts in the owning window reattach by endpoint id.
- Attach replays the ring before live fan-out.
- Pane close detaches; explicit endpoint close kills the PTY.
- Missing or ABI-broken `node-pty` rejects attach loudly.

The Nexus provider talks to the local daemon terminal socket directly through
the Lens Python backend:

- The backend reads
  `~/.nexus/terminal-endpoints/{session}.json`.
- The manifest must contain a matching `session_id`; missing or mismatched
  manifests fail loud.
- The backend dials the Unix domain socket, authenticates with the manifest
  token, sends `HELLO`, and relays:
  - daemon `OUTPUT` -> `nexus:terminal` event `{ attachId, seq, kind: "output", chunk }`
  - daemon `ERROR` -> `kind: "error"`
  - socket close -> `kind: "exit"`
  - frontend input -> daemon `INPUT`
  - frontend resize -> daemon `RESIZE` only for endpoints with `resizePty: true`
- `chunk` is base64 of raw PTY bytes. The Nexus provider decodes it to
  `Uint8Array`; the renderer never assumes UTF-8 text.

## 7. Nexus entry requirement

Nexus agent brief exposes "Open terminal" through the existing declarative
Lifecycle storage-row action, gated by
`runtimeCapabilities(runtime).includes("attach")`. Non-PTY runtimes must not
show the action.

Selecting the action opens a terminal main pane titled for the selected agent.
The terminal pane owns its endpoint binding; moving, tabbing, floating, or
detaching it later must not change the endpoint.

On phones the Nexus agent terminal is a passive viewer: both `writable`
and `resizePty` are false. Pan the source grid inside the viewer without
focusing the system keyboard or changing the remote terminal geometry.

Desktop Nexus terminals are writable and declare `resizePty: true`. The latest active
viewer owns the PTY geometry. A focused Lens pane claims it on activation or
human input, and an active pane fits the PTY when its viewport changes. An
unmatched size broadcast, including one at equal dimensions, retires the
previous claim. Passive panes follow the PTY grid and clip or pad their viewport
without resizing it. Automatic terminal query replies are forwarded without
claiming geometry. Renderer recovery remains silent until the source is ready
(§10).

## 8. Gateway-independent Nexus terminals
The local daemon owns terminal identity and bytes. `terminal_attach` must not
resolve a Gateway, read its members, or require its PID/health before dialing
the daemon terminal socket. The bounded existing `nexus --json agents show`
read verifies the local durable agent and its exact active runtime through the
daemon. It preserves the host's CLI caller credentials; it never mints a caller,
opens a store, or revives a session. Exact bindings must match both returned
agent and session IDs. Legacy names resolve once to an exact local session.
A harness CLI adapter then uses session-only `nexus pty-attach`, while the raw
PTY path keeps the authenticated manifest + Auth/Hello daemon socket protocol.

Gateway URL on a persisted exact endpoint is an origin fence, not a liveness
probe. It must match this Nexus home's local discovery URL or this process's
previously observed local discovery binding if shutdown removed the file.
A different local URL or Nexus home, unknown local origin, mismatched or
inactive runtime fails visibly. A stale Gateway PID cannot veto a live daemon
terminal. This does not change C6's Gateway status or stale-PID exclusions.

A selected lane terminal retains its own endpoint and mounted connection when
Gateway status disappears, including C6 clearing the roster entirely. The
last proved exact lane's attach capability may keep the Chat/Terminal switch
available during that loss; each new attach revalidates at the daemon. This
historical capability never authorizes a Gateway mutation or claims live
Gateway presence. The header says Gateway offline and omits Interrupt. Changed
pane selectors, a different source or a proved replacement viewer retire the
selection; returning to old labels cannot restore it automatically. Same-source
reconnect reads do not remount an already authenticated daemon terminal.

Enforcement: stopped-Gateway backend regression with actual authenticated UDS
streaming; mounted outage/stale-PID/reconnect and replacement controls; bounded
CLI selector/output/cancellation checks and existing provider/codec tests.
Source tests do not certify a packaged install or native app hand-check.

 source-transition correction: a legacy lane with exact agent/session
selectors but no URL retains its Gateway captured on entry. Both `gatewayUrl`
and `offlineGatewayUrl` in status are explicit source evidence; a different
value retires the selection. Backend attach rechecks the Nexus home and local
origin after the awaited identity read and before either adapter is reached.

 exact-runtime replacement correction: a newly proved agent/session
identity immediately retires the previous runtime's cached attach capability,
even while the new runtime read is pending under the same display name.
Terminal selection belongs to that exact identity's presentation lifetime;
A-to-B-to-A requires a fresh click. Mere Gateway evidence loss preserves the
same identity and selected terminal connection.

## 9. Initial screen readiness
A terminal provider may return `TerminalConnection.start(): Promise<void>` when its output
reader must be armed explicitly. Core waits for the first mounted engine, then subscribes to size and output immediately
after connecting. It waits for any joining engines before invoking `start`; eager providers
without `start` retain immediate output subscription. Providers without this optional method retain their existing behavior. A start failure
closes that exact connection and reports the error through the existing terminal error seat;
closing/replacing a connection while start is pending cannot revive it later.

The Nexus provider reserves/authenticates its exact attachment with `terminal_attach`, which
returns the attach ID before any terminal event is emitted. Both the daemon-socket and hosted
CLI adapters hold their reader until `terminal_start({attachId})`. After core's listeners are
registered, the provider starts that attachment once. Start confirms initial output delivery,
not merely a spawned reader; an error, close or five-second initial-output timeout fails visibly.
Size alone or an empty output frame is not initial output. The first screen must reach a
ready engine directly; the bounded byte replay ring is not an engine-loading queue. This releases the daemon's existing
ordered size/current-screen snapshot/live-byte stream; it creates no synthetic screen, cache
as authority, Gateway lookup, keystroke, redraw command or PTY resize. Repeated start is
idempotent. Closing an unstarted attachment cannot start or emit it later. Events for another
attach ID never become initial-paint evidence.

The endpoint, pane carrier and runtime ownership rules in sections6–8 remain authoritative.
This readiness door controls only the lifetime of a local stream reader.

A provider that supplies a fresh authoritative screen on each connection may declare
`TerminalConnection.replayStrategy: "fresh-connection"`. Late views of that endpoint then
get a separate source attachment, with their own listener/start lifetime, instead of a
bounded byte-ring fragment. Endpoint identity stays `providerId + endpointId`; this is
resource restoration policy. Closing that late view detaches only its own stream. Default
providers keep their shared connection/replay behavior. Nexus declares this strategy for
exact runtime bindings, so a
large byte burst cannot evict the only full screen and leave a later pane blank; it creates
an additional authenticated viewer, never another PTY or agent runtime.

Legacy name-only endpoints keep their existing restoration policy. A name may have been
reassigned; it cannot authorize an automatic fresh connection to a replacement runtime.
The initial listener-before-reader fix applies to both exact and legacy attachments.

## 10. Renderer recovery and full redraws
The engine adapter contains renderer exceptions and Ghostty integrity failures during
terminal operations and deferred paints. Lens immediately retires the affected engine
and clears its pane's damaged display. The replacement has a fresh WASM instance and
repaints the source screen. Other views keep their own engines and connections.

For a provider declaring `replayStrategy: "fresh-connection"`, the affected view opens
its own fresh attachment to the same endpoint under §9. It subscribes to authoritative
size and output before starting the reader, then renders that source's current screen
and subsequent output in order. The affected view stops consuming the original stream
before switching. The existing attachment continues serving any other views.

Shared providers without a fresh-screen guarantee may restore a view from a complete
retained stream, with PTY geometry applied in stream order. This replay is bounded.
Legacy name-only endpoints stay on their original attachment. When no complete replay
is available, the source fails, or replacement initialization fails, the pane uses its
terminal error display. Recovery sends no input or PTY resize commands. This includes
renderer-generated replies. The replacement remains in recovery through retained replay
or until the fresh source confirms readiness under §9.

To prevent pinned `ghostty-vt` WASM page-integrity traps (`UnmarkedStyleRow`,
`MissingHyperlinkData`) on v1 adopted and v2 mux snapshots, the engine adapter normalizes
incoming VT streams before WASM parsing: bounding distinct SGR styles below Ghostty's
per-page StyleSet capacity-growth threshold, preserving safe OSC 8 hyperlinks within
Ghostty's zero-reallocation per-page hyperlink budget while dropping overflowing link tags
(keeping their visible label text), and clearing active/primary styled cells before
emitting real `ESC c` (RIS) so full VT/input mode reset semantics (such as bracketed paste
and scroll regions) remain intact. Recovery remains active (keeping input and resize muted)
until both source readiness under §9 and any scheduled deferred WTerm paint succeed. If a
restored snapshot still faults during standard recovery (including on its first deferred
paint after source readiness, after engine initialization succeeds), the pane escalates
once to a bounded `safe-redraw` recovery phase (stripping SGR/hyperlink/REP hazards while
remaining silent on input and resize until ready and painted) so restore does not leave
the pane blank. Once escalated, that fallback engine instance deliberately stays in
`safe-redraw` mode for its lifetime so the fallback WASM instance remains at `style_id = 0`
and cannot re-trap mid-session (a fresh pane mount starts in `normal` mode); a failure
during `safe-redraw` or engine initialization ends recovery regardless of elapsed time.

Full-screen clears and alternate-screen changes repaint the affected grid from Ghostty's
current cells, including when a control sequence crosses output chunks. Ghostty owns
the VT state throughout redraw and recovery.
