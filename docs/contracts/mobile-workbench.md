# Mobile workbench (T-1300)

The browser uses the same workbench, command registry, plugin contributions,
navigation, stores and projections as Electron. Gateway owns entry: the
remote /lens/ route and /lens/socket upgrade require a paired owner device
and a current passkey session. The relay transports traffic; it does not
authorize it. No query-string bearer, alternate login or browser-held
desktop credential. Gateway is the sole network-facing listener. The
opt-in Electron endpoint serves the production bundle and a WebSocket on
a private local Unix socket. No public desktop listener or renderer proxy.

Electron serves its own `dist/`. Only when the release cache's
`<sha256>/host/dist` is absent does it use the matching
`<sha256>/renderer/` beside that host. No symlink or lookup of a different
build is needed. An incomplete existing bundle is a startup error.

The entry document owns the opening status and explicit reload link until
React mounts. Only fingerprinted static assets can be cached privately;
the entry, errors, and socket data must not be cached.

Only HTTP(S) /lens/ installs the mobile transport, before runtime creation.
Electron keeps IPC. An invoke has one connection-local id, command and args;
its result carries the same envelope as desktop IPC. Subscriptions are
connection scoped and events retain their original payload and ownership.
Desktop operations use a distinct command family. Uploads use the browser
picker. Shell input, size and output stay bound to the owning connection;
disconnect retires that connection's shells, not the desktop's terminals.

Browser upgrade alone is not readiness. Before sending any subscription
or command the client requires the Electron peer's pong on that socket
through Gateway's authenticated route. The connection bar owns disconnect
notices; normal application errors still surface. Connection loss rejects
mutations without claiming that they did not run. Only argument-free
bootstrap reads (plugin registry, Nexus status and project list) may retry
across a break. Reconnect restores live subscriptions including those awaiting
their first acknowledgement, never sends, approvals or queued input.
Channel registrations on the backend are connection-local, retired
on disconnect and re-established with a reset gap on reconnect. The
workbench stays mounted so unsent drafts survive. Reload only
on explicit choice. If entry expires, re-enter through Gateway.
On foreground the client may send a single `{"type":"ping"}`; its
Electron peer returns `{"type":"pong"}` without invoking the backend.
Silence retires the socket. Automatic retries are bounded and never retry
an explicit access refusal. Phone queue cancellation requires confirmation
before requesting the same revision-bound mutation as desktop.

On narrow screens the rail's existing destinations provide Chats, Board,
Files and More. Pane and floating content stays in the same layout model;
selecting a tab reveals the original surface, not a second session. The
Brief action comes from the same contribution seat as desktop. Phone
chrome must not change desktop geometry or introduce plugin-specific
command handling. Wide desktop screens keep the tiled layout. A phone
served through /lens/ retains the phone rails, sheets and gestures even
when its browser reports a wide layout viewport.
The phone header shows the active chat identity once. Transcript, banners
and composer occupy separate rows so typing and resizing never cover the
last message. The model name wraps and the bottom tabs reserve the device
safe area.

On phones the focused pane fills the page. The phone tab picker replaces
the desktop tab strip. Content assigned to the right region on desktop
appears as a page in its own right, except for file redirects below. Returning
to chat hides that page without closing it or retiring its drafts. Opening
an agent shows only the conversation; its Brief opens on explicit request.

Phone Files buttons reveal the [T-1019 Files pane](surface-frame.md) full
screen, preserving the selected sub-tab and draft. A file link or chip in
chat opens the same Files pane on that file in a drawer from the right.
Drag the leading grip or header left to expand (or tap the grip); drag
right a quarter of the drawer width or flick right to dismiss. Back,
Close or a tap outside returns to the undisturbed chat.
Dismissal never closes the pane or its drafts. The row is Up, All files,
then one tab per open file. All files owns the tree on phones (no side
split); Read | Edit stays inside the selected file, never a separate screen.

The app icon, entry, tab icon and header use the same Lens 1c-i artwork.
References use the desktop chips, including peer identity, not phone
lookalikes. On phones one tap previews without waiting for a second tap,
a double tap at the same point through the sheet navigates, and a
hold opens the reference menu as a sheet. The same gestures apply to
corresponding agent, ticket and file rows. Embedded row controls keep
their own actions. A scroll cancels the pending hold.

Phone peeks show identity, status, a short preview and Open. Agent sheets
show the last one or two messages, Reply and Open chat. Context, model,
usage and timestamps belong in the full view. The handle and header expand
upward; a downward flick or quarter-height drag dismisses, as do Back, the
backdrop and Close. Scrolling inside a preview takes precedence away from
its top. Open in rail is not a phone action.

Browser Back/Forward, the Lens arrows and Android Back share a document-local
trail. A peek is a step between a chat and the ticket it opens. Menus and
the Files drawer close before the underlying page changes. Re-selecting the
same destination adds no visit. Returning focuses a live surface and restores
its sub-tab and scroll; it cannot recreate a closed file or replay a command.
Only a run marker and index go into browser history, never a path, message
or credential. At the first screen Back stays inside Lens.

[C40 comment threads](comment-threads-ui.md) open above the file on a
phone. [C42 editor plane](editor-plane.md) reads an explicit upload as
a new host copy, never as a path on the phone.

### Android client (T-1302)

Capacitor loads the owner's HTTPS node at `/lens/`. Nexus owns the login,
passkey challenge, device session and `/lens/socket`. Only a matching hashed
renderer asset may come from the APK. A desktop upgrade that changes the hash
falls through to HTTPS. No credentials move between browser profiles. If
WebView lacks WebAuthn the user can stay in a Custom Tab for the entire session.
On successful mobile startup the Linux host publishes the Android package
and public signing fingerprint in `$NEXUS_HOME/android-app-links.d/lens.json`
(default home `~/.nexus`, directory 0700, file 0600, no symlinks). Starting
with mobile disabled removes only that registration. The Gateway serves the
association and validates the origin; Lens never handles login credentials.

The web origin has no Capacitor plugin access. Its only Android-specific output
is a long-press haptic request restricted to the node's top frame. Hardware Back
offers a cancelable `lens:android-back` event to the phone trail; outside
the workbench Android may background the task. It never walks login history.
Android consumes the system, cutout and IME insets outside the WebView.
