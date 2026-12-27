# Mobile workbench
Block replies use the existing bound chat quote draft. Only source-proved agent
paragraphs, headings and list items offer replies. Phone editing sits in flow below the
block. Done and Back collapse it without sending. First nonblank edits determine
number and send order; clearing removes the number. Desktop keeps its keyboard
tray, where Done advances like Enter. Both show a borderless composer field with a source chip.
The source chip shows plain text. On desktop and phone, Send counts this
chat’s nonblank item answers even with an empty composer. One ordinary Send carries each source quote and answer, then composer text.
Only the accepted snapshot clears, never later edits or a different lane.
Blocks never gain a reply outline, border or shadow. Unanswered blocks reveal
only the arrow (underlined for keyboard focus) on hover, keyboard focus or a
brief phone tap. Revealing never starts a reply. Numbered answers stay visible.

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
build is needed for entry. An incomplete existing bundle is a startup error.
On mobile startup, retain the current fingerprinted assets beside the private
socket. On replacement only the immediately preceding snapshot can satisfy
missing hashed asset requests, for 24 hours including restarts. Never fall
back for HTML, unversioned files or mockups. Limit each snapshot to 64 MiB
and 4096 files. Retention failure must not prevent serving the live build.

An agent terminal on the phone follows the source dimensions as a read-only
viewer (C18 §7). Only the terminal viewport scrolls horizontally. Opening
or touching it must not summon a keyboard or claim the desktop PTY.

The entry document owns the opening status and explicit reload link until
React mounts and the main stylesheet loads. HTTP caching is private and limited to fingerprinted assets.
Never cache the entry, errors or raw socket traffic.

### Phone read projections
The desktop owns the model registry. Phones hydrate `nexus.model_registry`
from the authenticated replica and refresh on `lens.nexus/models` invalidations
and lane recovery. This is silent: no sync control, prompt or toast. Replicas
contain only name, type, logical location, enabled, revision and the cleanup model choice; routing and
revision checks remain authoritative at invocation. Never send desktop endpoints
or key references, including to legacy mobile readers. Mobile cannot configure
models. Clear the projection on cache scope reset.

Browser and APK use the same IndexedDB implementation in their respective
origins. Only an authenticated initial ping/pong can unlock the local copy.
The device, session, key epoch and Gateway process scope the in-memory key;
it is never saved. Owner expiry, logout and revocation clear active copies,
notify other tabs and erase the database rows. A closed phone has only
ciphertext; a different scope clears it before hydration. Missing support
or unavailable storage falls back to live reads, never plaintext storage.

Board, fleet and exact viewer-bound local histories may paint from encrypted
rows while live reads are pending. They prove no identity, lane ownership,
presence, delivery or ability to act. Peer, agent-viewpoint and unbound DM
reads require live verification. Session and channel windows resume from
their retained anchors. The mobileReplica.json read list permits a revision
hint on existing commands. The desktop still executes each read and returns
a checked delta or a complete answer for a missing or unusable baseline.
Repair a bad delta once. Never replay a mutation. Limit the encrypted store
to 256 rows, 32 MiB total, 8 MiB per value.

Live pushes update projections over existing subscriptions. The phone
tracks seen heads and unread dots locally for bound sessions and channels;
it never requests desktop history scans for badges. Missing observations
are not proof of an unread count.

Only HTTP(S) /lens/ installs the mobile transport, before runtime creation.
Electron keeps IPC. An invoke has one connection-local id, command and args;
its result carries the same envelope as desktop IPC. Subscriptions are
connection scoped and events retain their original payload and ownership.
Desktop operations use a distinct command family. Uploads use the browser
picker. Shell input, size and output stay bound to the owning connection;
disconnect retires that connection's shells, not the desktop's terminals.

On foreground or focus, skip pending retry delays. Replace a socket immediately
if it has received no frame for at least one second or its handshake has
waited that long. Probe a recently active socket. A failed visible probe
reconnects immediately. Subsequent failures use normal backoff. Respect
explicit refusal and never replay interrupted writes.

Browser upgrade alone is not readiness. Before sending any subscription
or command the client requires the Electron peer's pong on that socket
through Gateway's authenticated route. A temporary amber dot reveals reconnect
details on tap. Check-delivery wording applies only to a send interrupted
in flight. The offline bar owns terminal disconnect
notices; normal application errors still surface. Connection loss rejects
mutations without claiming that they did not run. Only argument-free
bootstrap reads (plugin registry, Nexus status, project list, active profile
and profile list) may retry
across a break. Reconnect restores live subscriptions including those awaiting
their first acknowledgement, never sends, approvals or queued input.
A restored lane emits a reset even if the break interrupted its first
acknowledgement. A typed `LENS_DISCONNECTED` interrupts a session read
without pausing the observer or replacing its retained rows with an error.
The transcript reset requests the latest page for the still-observed lane.
Real recording failures still require explicit retry.
When a disconnect interrupts the optional initial profile mount, keep the
resolved profile and use the existing lazy mount on first send. Do not
replay the profile mutation.
Client and peer independently bound ordinary calls (48 per connection) and
send operations (16 shared on the host, including attachments and turn controls).
Reads cannot consume send admission. Never hold a send
behind snapshot reads. Report non-admission explicitly and distinguish it
from an unknown outcome after transport loss; never replay a mutation.
When all ordinary slots are occupied, one ticket view can still request
associations, updates, comment threads, board links, review rounds, events
and attributed activity (one extra call per command, per peer).
`board.unattributed_list` is an ordinary deferrable read without a reserved
ticket slot. Board writes are never deferrable reads. Byte limits still
apply. Only explicitly allowlisted reads
(replica, ticket and extra read lists) can wait: up to 96 additional calls
on the client, four running per connection on the host with at most 20 s
waiting for a worker. The host caps ordinary active calls at 64, reserving
room for new peers. On disconnect, drop undispatched reads and cancel active
reads by Electron's own invoke ID. The renderer cannot mark commands
cancellable. Subscriptions keep their separate teardown; mutations never
receive this cancellation signal.
Diagnostic IDs and timestamps correlate tap, socket, relay and desktop
receipt. A short digest of the client key joins the submit log to the
receipt, which carries the message or command ID for delivery logs. No
content, user identity or credential belongs in these timing records.
Channel registrations on the backend are connection-local, retired
on disconnect and re-established with a reset gap on reconnect. Restore
at most four registrations at once. The shared transcript lane is foreground.
Publish readiness after foreground acknowledgement and restore the remaining
subscriptions in the background. Without a foreground lane, wait for all
registrations. Ignore retired connections and listeners. Deliver one reset
per restored lane and limit reconnect channel history syncs to two at once.
The
workbench stays mounted so unsent drafts survive. Reload only
on explicit choice except for an obsolete module import: on a Vite chunk
load failure, recheck the uncached same-origin entry. Only a changed hashed
entry permits automatic reload, once per target build per tab. Flush the
existing structural layout, keep the URL, never replay a command. Offline,
login and unchanged-build responses retain normal error handling.
If entry expires, re-enter through Gateway.
Each initial ping can carry a random per-connection identifier. After a break
it may also report the prior connection ID, numeric close code, fixed cause,
time, age and visibility/network-change flags. Those flags are observations,
not proof of a network switch. Gateway joins the socket to a process-local
device pseudonym and carrier stream ID. The blind relay only knows the stream
ID. No raw reason text, network address or account details enter these logs.
During restoration, lane resets run only after all registrations finish.
A suspended, browser-cached document keeps its lane descriptors until return.
On foreground the client may send a single `{"type":"ping"}`; its
Electron peer returns `{"type":"pong"}` without invoking the backend.
Silence retires the socket. Automatic retries are bounded and never retry
an explicit access refusal. Phone queue cancellation requires confirmation
before requesting the same revision-bound mutation as desktop.

On narrow screens the rail's existing destinations provide Chats, Board,
Projects and More. Pane and floating content stays in the same layout model;
selecting a tab reveals the original surface, not a second session. The
Brief action comes from the same contribution seat as desktop. Phone
chrome must not change desktop geometry or introduce plugin-specific
command handling. Wide desktop screens keep the tiled layout. A phone
served through /lens/ retains the phone rails, sheets and gestures even
when its browser reports a wide layout viewport.

At every saved split the one visible phone pane fills its parent; desktop
ratios are retained. In both the browser and Android WebView, Projects
Center uses the phone header as its only title, omits the desktop click
hint and wraps full project names on its cards.
The global Board list uses one status strip with a
fixed Search button. Search replaces the strip without changing the chosen
status, including when no rows match. The other Board views remain available
at the end of the strip. Project tabs retain their own controls.
While requests are pending, the phone host reserves one 44px Needs you row
below the header, separate from the composer. Tap opens the existing oldest-first
sheet on the displayed request. Live prompts lead, followed by the soonest
expiring question, then the oldest remaining request. The border sweeps once
on appearance unless reduced motion is enabled.
Desktop retains the corner pill.

System requests show a shield and System in both layouts. An explicit
`metadata.requesterKind` wins. Only when absent, the legacy producers
`nexus-daemon`, `nexus-accounts` and the `nexus-accounts-probe` source count
as system. The sign-in subject names the account label and harness. Never
substitute a system requester for the session owner.

The only internal sign-in destination is
`lens://settings/accounts?action=sign_in&harness=<harness>&accountId=<id>`
in that exact order. Accept agy, claude, codex, opencode or hermes and an
`acc_` prefixed uppercase ULID. Open Accounts inside Lens and match the
current account and harness before presenting sign-in. A remote phone
shows the existing desktop-only guidance. Opening the card never starts
login. HTTP(S) destinations keep their browser path.

The phone header shows the active chat identity once. Transcript, banners
and composer occupy separate rows so typing and resizing never cover the
last message. The single phone composer pill shows +, text, an optional
[draft edit action](chat-pane-binding.md#draft-edit-actions) and round Send.
The visible agent title opens a single Agent sheet, also reachable by
holding the exact live roster row. Auto-accept reflects broker policy;
the conversation supplies model, effort and terminal via its own title slot.
The lane supplies inbox, details and authorized lifecycle actions. A target
change revokes the sheet and pending Stop confirmation. Other titles
retain their model picker and Tools behavior. Changing
panes never routes model changes to another session. The bottom tabs reserve
the device safe area. Their order is Chats, Board, Projects, More. Projects
opens Projects Center. Files is available in More even during a takeover.
Chats contains only the Nexus plugin roster and conversations, never native
sessions. If Nexus isn't available, show an unavailable state instead.
The Nexus build hides native Egregore Chat on both desktop and phone.
Restored native chat lanes show a workspace landing without changing saved
bindings or runtime startup. Development builds retain native Chat.
Chats and More open the left rail over the current page.
More uses one toolbar for the active rail tab, search, editing or launching, and close.
The Workspace preview shows up to three Main tabs including the active one.
Show all tabs expands the list in place. Settings lives in the rail dock’s overflow.
The toolbar and dock stay visible while the list scrolls. The collapsed
icon spine and its pin controls stay on desktop. The phone Plugins tab lists
both pinned and unpinned destinations without modifying desktop preferences.
One tap on an agent or channel row reveals its chat in main and dismisses the drawer.
The peek gestures apply to inline references. Pull from the left edge
to open; swipe the grip left, tap the backdrop or use Back to close.

On phones the focused pane fills the page. Even previously floating surfaces
are pages, without desktop placement menus, docking actions or window chrome.
The phone tab picker replaces
the desktop tab strip. Content assigned to the right region on desktop
appears as a page in its own right, except for file and web redirects. Returning
to chat hides that page without closing it or retiring its drafts. Opening
an agent shows only the conversation; its Brief opens on explicit request.

Phone Files buttons reveal the [ Files pane](surface-frame.md) full
screen, preserving the selected sub-tab and draft. A file link or chip in
chat opens the same Files pane on that file in a drawer from the right.
Browser links use the same right drawer with an isolated HTTPS preview and
an external link for sites that disallow embedding.
In a right drawer the active surface owns one header. Tap the filename
or URL to copy it. Read/Edit stays beside the filename, and overflow
holds the other tools. Show only the surface's own scrollable tabs, never
the desktop pane strip. The shell provides a fallback close button while
the surface is loading. The content fills the drawer below the controls.
Drag the leading grip left to expand (or tap the grip); drag
right a quarter of the drawer width or flick right to dismiss. Back,
Close or a tap outside returns to the undisturbed chat.
Dismissal never closes the pane or its drafts. On the full page the row is Up, All files,
then one tab per open file. All files owns the tree on phones (no side
split); Read | Edit stays inside the selected file, never a separate screen.
tapping a tree row opens its file at full width in that same pane.
C47 mock-ups instead open their own Mock-ups drawer.
The tree and the editor occupy consecutive visits, even when Files first
appears with a file selected. Switching file tabs updates the editor visit.
Browser, Android and Lens Back return to All files in one step. Forward
selects the latest file only if its tab is still open. A peek or a file
drawer over chat adds no visit and Back dismisses it in place.

The app icon, entry, tab icon and header use the same Lens 1c-i artwork.
Phone text selections in rendered Markdown and code offer Comment. Android's
floating selection menu asks the renderer whether the active selection can
be commented on and rechecks on activation. No selected text crosses the
native boundary. The web pill and native action use the same source placement.
References use the desktop chips, including peer identity, not phone
lookalikes. On phones one tap previews without waiting for a second tap,
a double tap at the same point through the sheet navigates, and a
hold opens the reference menu as a sheet. The same gestures apply to
corresponding agent and ticket rows. File links and chips open on a single
tap; holding still opens the menu. Embedded row controls keep
their own actions. A scroll cancels the pending hold.

Phone peeks show identity, status, a short preview and Open. Render from
the current snapshot immediately; start a phone agent peek's live reads
only if it is still open after the double-tap window. Agent sheets
show the last one or two messages, Reply and Open chat. Context, model,
usage and timestamps belong in the full view. The handle and header expand
upward; a downward flick or quarter-height drag dismisses, as do Back, the
backdrop and Close. Scrolling inside a preview takes precedence away from
its top. Open in rail is not a phone action.

Browser Back/Forward, the Lens arrows and Android Back share a document-local
trail. Peeks and both rail drawers are ephemeral: they never add a visit or erase Forward. Back
dismisses it in place. Open closes it and visits only the destination;
returning goes directly to the underlying page, never the peek. Menus and
the Files drawer close before the underlying page changes. Re-selecting the
same destination adds no visit. Returning focuses a live surface and restores
its sub-tab and scroll; it cannot recreate a closed file or replay a command.
Only a run marker, index and one-shot asset upgrade hash go into browser history, never a path, message
or credential. At the first screen Back stays inside Lens.

[C40 comment threads](comment-threads-ui.md) open above the file on a
phone. [C42 editor plane](editor-plane.md) reads an explicit upload as
a new host copy, never as a path on the phone. Only in a comment-enabled
code view, the line-number column owns touch drags. Drag a range, or tap
the two lines. Either endpoint can be dragged. This is the same inclusive
line choice as on desktop, not a text selection or edit. The text area
keeps native scrolling. The Comment control is at least 44 px square; the
draft and Save stay within the visible phone pane above the keyboard.
In Edit, opening the keyboard reveals the focused caret without changing
the editor selection. A touch on a preview action survives focus changes.

### Android client
Phone dictation defaults to the phone service. Voice settings may opt this origin
into High quality (Whisper). The APK offers a top-frame-only `lensSpeech` message
port at the selected node's Lens page. Match start/stop/cancel and partial/final
responses by request ID; tear down on backgrounding, navigation or node change.
One tap owns a recording across natural speech-service stops. Renew with a new
request ID after each native final or silence. Timeouts cover startup and
explicit Stop only. No later attempt may reopen a cancelled recording.
Prefer Android on-device recognition when available. Browser and OS speech
services may require network access. Insert raw text; only explicit Send forwards
voice context for Gateway cleanup. Optional authenticated ping diagnostics carry only a
random utterance ID, allowlisted stage and timestamp, never words or audio.

Capacitor loads the owner's HTTPS node at `/lens/`. Nexus owns the login,
passkey challenge, device session and `/lens/socket`. Only a matching hashed
renderer asset may come from the APK. A desktop upgrade that changes the hash
falls through to HTTPS. A fresh install has no node. Enter a relay UUID or
address, paste the full signed pairing payload or decode it locally from the
camera or a chosen image. Only the selected UUID is remembered by the picker.
The default sign-in uses a Custom Tab for a fresh owner passkey check. The
fixed Lens callback returns only state and a one-use code valid for 60 seconds.
The initiating app exchanges the code with its in-memory S256 verifier on
the selected HTTPS node. Browser cookies are not imported. A node switch
or process exit abandons the attempt. WebView sign-in is a build-time opt-in.
On successful mobile startup the Linux host publishes the Android package
and public signing fingerprint in `$NEXUS_HOME/android-app-links.d/lens.json`
(default home `~/.nexus`, directory 0700, file 0600, no symlinks). Starting
with mobile disabled removes only that registration. The Gateway serves the
association and validates the origin; Lens never handles login credentials.

The web origin has no Capacitor plugin access. Only the node's top frame
can request a long-press haptic or reopen the native node picker. Hardware Back
offers a cancelable `lens:android-back` event to the phone trail; outside
the workbench Android may background the task. It never walks login history.
Android consumes the system, cutout and IME insets outside the WebView.

### Phone agent switcher
Order the human operator’s conversations by the latest DM in either direction
on the selected Gateway. The first five contacted peers lead. Uncontacted
agents follow contacted agents alphabetically. Service identities are omitted.
Presence never changes order. Use the phone’s own recent list only if the
Gateway cannot answer and there is no current-source cached result.

The read-only `dm_recency` command calls `GET /api/v1/dms/recency` once.
Never request individual histories or acknowledge a message to establish order.
Reuse the current store, Gateway and authority epoch’s result for up to a minute
between opens. DM revision or roster changes refresh the result. Older
Gateways may lack this endpoint.

### Phone cache and startup diagnostics

After an authenticated pong, allow 1.5 seconds for initial cache activation.
On timeout discard the cache handle, invalidate late reads and continue live
RPC without a cached projection. Remount if an existing owner cannot be verified.
The Electron peer logs first subscription and up to eight RPC starts/results
per connection plus up to 32 additional subscription pairs. Record only fixed
operation names, ordinal, timing and status. ACK measures desktop acceptance.
The phone reports elapsed time from initial loss to the latest socket attempt
(including failed attempts), then time to browser open, bounded to one day.
Never include payloads, keys, raw errors or arbitrary command names.

On phones, the entry starts the workbench after authenticated transport setup
while the main stylesheet is in flight. Registration, subscriptions and reads
are independent of style completion. Keep the opening status and reload link
accessible until the main module and all marked styles load. A failed stylesheet
keeps the recovery surface. Native shells retain normal Vite loading.

Register the existing push worker at phone boot without requesting permission
or awaiting registration. Cache only successful same-origin fingerprinted
script and stylesheet GETs under /lens/assets/ (768 entries FIFO). Bypass
navigations, unversioned paths, redirects, ranges, query strings and private data.
An unavailable cache falls back to the network.

Trace desktop static transfer completion separately from phone bootstrap
milestones. Record only asset category, size, status, timing and completion
on the desktop hop. Report fixed stage names once per socket. A desktop finish
does not establish that the phone received the asset.

Show a loading status while a phone surface awaits plugin activation. Give
each bootstrap, frontend binding or activation RPC four seconds on the wire.
Only the [registration policy](plugin-interop.md#interrupted-renderer-registration)
may retry these steps. Never replay plugin invocations or user actions.

For an active mobile Nexus agent session or DM, report `chat_surface_mounted`
on surface commit even while waiting for binding or roster resolution.
Report `first_transcript_rows` on the first committed nonempty chat projection,
including a cached preview. Neither signal proves paint or live history freshness.
Send only the stage name once per socket, without identifiers, counts or content.

Activating the Nexus chat and rail must not require downloading the dashboard,
settings, thread archive or auxiliary panes. Register their surface bindings
during activation and load their components on first render. Keep the loading
status local to the requested surface so other panes remain usable.

### Phone discussions

The Gateway forwards each frame only while the same owner passkey session,
device and key epoch remain valid. Only that private socket receives the
phone discussion binding. An invited device has no binding. No role,
author or operator credential from a frame grants access.

After the initial pong, before importing the runtime, ask
`comments.capabilities` once per connection. With the marker off the
former runtime stays in use. With it on, `comments.discussion` dispatches
the same named commands as desktop. No Python fallback on failure.
On Nexus 0.3.1 the host resolves the one active owner through
`discussionAuthor` and checks the same owner on every call. An admin
without the owner role is insufficient.  replaces that lookup.

The phone shares one `lens:phone-discussions` subscription on its existing
socket. Notices carry no text. Invalidate readers on reconnect, release the
subscription on disconnect and never replay a write on socket recovery.
A changed owner or storage mode requires a new runtime. For failed sends,
keep the draft in memory and follow the [comment retry contract](comment-threads.md#manual-comment-retry).
