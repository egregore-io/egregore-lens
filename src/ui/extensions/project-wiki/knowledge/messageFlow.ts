export type Place = "window" | "main" | "bridge" | "daemon" | "agent";
export const PLACES: readonly Readonly<{ id: Place; name: string; what: string }>[] = [
  { id: "window", name: "Window", what: "Lens, renderer" }, { id: "main", name: "Main process", what: "Lens, Electron" }, { id: "bridge", name: "Bridge", what: "Plugin in Nexus, Rust" },
  { id: "daemon", name: "Daemon", what: "Nexus, Rust" }, { id: "agent", name: "Agent", what: "Claude, Codex and others" },
];
/** What the example is made of. `digest` is worked out from the text, the way Lens does it. */
export type Example = Readonly<{ text: string; digest: string }>;
export type FlowStep = Readonly<{
  id: string; place: Place; fn: string; file: string; repository: "Lens" | "Nexus";
  does: string; why?: string;
  /** Lines as they stand in the file. "…" leaves some out. */
  code?: string;
  carries(example: Example): unknown;
  /** The way ends here. */
  end?: "good" | "refused" | "unsure";
}>;
export type Trouble = Readonly<{ id: string; name: string; says: string; steps: readonly FlowStep[] }>;
export type Flow = Readonly<{ id: "out" | "back"; name: string; steps: readonly FlowStep[]; troubles: readonly Trouble[] }>;

const UI = "plugins/lens.nexus/ui/", HOST = "src/host/bridgeLive.ts", MAIN = "electron/bridgeLiveHost.cjs", RUST = "plugins/nexus-lens/src/", CORE = "core/crates/nexus/src/daemon/";
const CALL = "m-41", AGENT = "a-ada", SESSION = "s-7";
export const commandOf = (text: string) => ({ callId: CALL, method: "chat.prompt", params: { name: "Ada", text, clientMessageId: CALL, agentId: AGENT, expectedSessionId: SESSION } });
const proofOf = (digest: string) => ({ daemonBootId: "boot-9", action: "live.command", targetDigest: digest, nonce: "once-only", issuedAtMs: "now", attestation: "this key belongs to the person here", sig: "Ed25519 signature" });
const signed = ({ text, digest }: Example) => ({ ...commandOf(text), operatorProof: proofOf(digest) });
const lens = (step: Omit<FlowStep, "repository">): FlowStep => ({ ...step, repository: "Lens" });
const nexus = (step: Omit<FlowStep, "repository">): FlowStep => ({ ...step, repository: "Nexus" });

/** The object as one text, with its names in order: the same words always give the same digest, in TypeScript and in Rust. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, part]) => part !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, part]) => `${JSON.stringify(name)}:${canonical(part)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}
export async function digestOf(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(commandOf(text))));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

const send = lens({ id: "send", place: "window", fn: "NexusUi.send", file: `${UI}runtime.ts`,
  does: "When you press Enter, Lens attaches a unique clientMessageId to the prompt before sending it.",
  why: "Keeping that single ID across retries lets Lens ask Nexus later whether this exact message was already accepted.",
  code: `const bridgeOutcome = await this.bridgeCommands.promptChat({
  clientMessageId,
  text: body,
  name: lane.args.name,
  agentId: lane.args.agentId,
  expectedSessionId: lane.args.sessionId,
});`, carries: ({ text }) => commandOf(text).params });
const run = lens({ id: "command", place: "window", fn: "BridgeCommandsClient.runLiveCommand", file: `${UI}bridgeCommands.ts`,
  does: "Wraps the prompt in a live.command request, reusing clientMessageId as the command's callId.",
  why: "Routing every command through this one helper guarantees every call ends in one known outcome: done, checking, rejected, not_sent, or unknown.",
  code: `const raw = await this.hub.request("live.command", {
  callId,
  method: innerMethod,
  params: innerParams,
});
return parseBridgeCommandOutcome(callId, raw);`, carries: ({ text }) => commandOf(text) });
const preload = lens({ id: "preload", place: "window", fn: "bridgeLive.request", file: "electron/preload.cjs",
  does: "Forwards the request from the isolated window into the Electron main process over the lens:bridge-live-request IPC channel.",
  why: "The window has no direct access to files, sockets, or keys, so it can request only the actions exposed here.",
  code: `request: (method, params) => ipcRenderer.invoke("lens:bridge-live-request", { method, params }),`, carries: ({ text }) => ({ method: "live.command", params: commandOf(text) }) });
const allow = lens({ id: "allow", place: "main", fn: "createBridgeLiveHost.connect", file: MAIN,
  does: "Checks the outer method and inner command against ALLOWED_REQUEST_METHODS and ALLOWED_LIVE_COMMANDS, refusing anything unlisted, and deletes any operatorProof supplied by the window.",
  why: "Only the main process may prove your identity; any proof sent from rendered window code is discarded before signing.",
  code: `if (!ALLOWED_REQUEST_METHODS.has(method)) {
  return { ok: false, error: \`Unsupported bridge method: \${method}\`, kind: "forbidden" };
}
…
// Never accept an operatorProof from renderer IPC; only the main process signs commands.
…
if (!ALLOWED_LIVE_COMMANDS.has(innerMethod)) {`, carries: ({ text }) => commandOf(text) });
const sign = lens({ id: "sign", place: "main", fn: "signOperatorRequest", file: HOST,
  does: "Computes the canonical JSON SHA-256 digest of the command via canonicalTargetDigest, adds a random one-time nonce, timestamp, and daemonBootId, and signs those bytes with the main process Ed25519 key.",
  why: "The key is generated in memory when Lens starts and never leaves the main process, so every byte of the command is tied to you and cannot be replayed.",
  code: `const targetDigest = canonicalTargetDigest(signedTarget);
const nonce = randomUUID();
const issuedAtMs = Date.now();
const signingBytes = Buffer.from(
  \`nexus-operator-proof-v1\\n\${att.daemonBootId}\\n\${proofAction}\\n\${targetDigest}\\n\${nonce}\\n\${issuedAtMs}\`,
  "utf8",
);
const sig = cryptoSign(null, signingBytes, att.privateKey).toString("base64");`, carries: signed });
const frame = lens({ id: "frame", place: "main", fn: "encodeFrame", file: HOST,
  does: "Prepends a four byte big endian length header to the JSON payload (refusing anything over 16 MiB) and writes it to lens-bridge.sock.",
  why: "A socket carries one continuous byte stream, so the length header tells the bridge exactly where each message ends.",
  code: `const header = Buffer.alloc(4);
header.writeUInt32BE(body.length);
return Buffer.concat([header, body]);`, carries: example => ({ id: "request-1", method: "live.command", params: signed(example) }) });
const laneStep = lens({ id: "lane", place: "bridge", fn: "classify_request", file: `${RUST}socket_server.rs`,
  does: "Classifies mutating commands as ordered and places this prompt into the lane named after its stable target (agent:<id> or session:<id>) via extract_command_lane.",
  why: "Two messages to the same agent stay strictly in order, while other agents and read queries proceed without waiting behind them.",
  code: `"core.query" | "live.command.status" => DispatchKind::ConcurrentQuery,
"live.command" | "core.command" | "session.compact" => DispatchKind::OrderedCommand {
    lane: extract_command_lane(method, &req["params"]),
},`, carries: example => ({ lane: `agent:${AGENT}`, method: "live.command", params: signed(example) }) });
const forward = lens({ id: "forward", place: "bridge", fn: "BridgeService.handle_request", file: `${RUST}socket_server.rs`,
  does: "Passes the live.command payload straight to the Nexus daemon via self.authority.forward_call without changing a field.",
  why: "The bridge holds no signing key and cannot edit the command without invalidating its SHA-256 digest and Ed25519 signature.",
  code: `// Pass-through unchanged so Nexus verifies the client's signed
// operatorProof and deduplicates by callId directly.
let call = json!({
    "mode": "query",
    "method": method,
    "params": params,
});
return match self.authority.forward_call(identity, call) {`, carries: example => ({ mode: "query", method: "live.command", params: signed(example) }) });
const verify = nexus({ id: "verify", place: "daemon", fn: "handle_live_command", file: `${CORE}daemon_ipc/live_command.rs`,
  does: "Rejects any caller identified as an agent or running inside a managed agent process tree, recomputes canonical_target_digest, and calls verify_proof on the signature, boot ID, 60 second age window, and unused nonce.",
  why: "Agents run on the same computer and can reach the same socket, so cryptographic verification separates your commands from theirs.",
  code: `let expected_digest = canonical_target_digest(&signed_payload);
if let Err(err) =
    state
        .operator_proofs
        .verify_proof(&proof, "live.command", &expected_digest, now())
{
    return proof_failure(request_id, err);
}`, carries: ({ text, digest }) => ({ ...commandOf(text), digest: { signed: digest, worked_out_again: digest } }) });
const once = nexus({ id: "once", place: "daemon", fn: "OperatorProofService.begin_command", file: `${CORE}operator_proof.rs`,
  does: "Checks whether callId is already completed, running, or new, claiming ownership as CommandSlot::Owner for this new command (also cross-checked against persisted outcomes in LiveCommandOutcomes).",
  why: "A duplicate retry returns the first answer or waits for the running call instead of executing the prompt twice.",
  code: `if let Some((recorded_digest, outcome)) = guard.outcomes.get(call_id) {
    if recorded_digest == expected_digest {
        return Ok(CommandSlot::Completed(outcome.clone()));
    }
    return Err(OperatorProofError::TargetDigestMismatch);
}`, carries: ({ text }) => ({ ...commandOf(text), slot: "Owner" }) });
const queue = nexus({ id: "queue", place: "daemon", fn: "enqueue_local_operator_harness_prompt", file: `${CORE}daemon_ipc.rs`,
  does: "Inserts the prompt row into the command_intents table of nexus.db via insert_before_shutdown_fence_with_retry, wakes the command worker, and only then returns done.",
  why: "Saving to disk before confirming prevents a daemon crash from losing an accepted message. Returning done means Nexus stored it, not that the agent has answered yet.",
  code: `let durable_command_id =
    insert_before_shutdown_fence_with_retry(state, row, None, None, false).await?;
state.store.notify_command_intent_inserted();`, carries: () => ({ ok: true, callId: CALL, status: "done", result: { commandId: "c-12", sessionId: SESSION } }) });
const prompt = nexus({ id: "prompt", place: "agent", fn: "submit_prompt_for_acceptance", file: "core/crates/nexus-contracts/src/ports.rs", end: "good",
  does: "Hands the prompt text to the session's active harness implementation (Codex app server, managed terminal paste, or headless ACP).",
  why: "Every harness implements this single contract port, so earlier layers never need program-specific delivery logic.",
  carries: ({ text }) => ({ session: SESSION, text }) });
const OUT = [send, run, preload, allow, sign, frame, laneStep, forward, verify, once, queue, prompt];

const piece = (more: object = {}) => ({ event: "live.piece", sessionId: SESSION, turnId: "t-3", pieceSeq: 5, pieceKind: "text", text: "Hel", ...more });
const seen = { bootId: "boot-9", liveSeq: 812 }, stored = { ...seen, bridgeSeq: 640, walKey: `${SESSION}:t-3`, walOffset: 1184 };
const emit = nexus({ id: "emit", place: "agent", fn: "WsSink.emit", file: `${CORE}services/ws_sink.rs`,
  does: "Converts each output chunk produced by the agent harness into a normalized event inside the daemon.",
  why: "Text, reasoning, and tool calls from every supported program travel through this single event format.", carries: () => piece() });
const publish = nexus({ id: "publish", place: "daemon", fn: "CoreEventHub.publish_live_piece", file: `${CORE}core_events.rs`,
  does: "Assigns an ephemeral per-boot liveSeq number and queues the live.piece frame for every matching subscriber, passing unknown piece kinds through as unknown.",
  why: "Numbering lets receivers detect missing pieces immediately, and unknown kinds remain visible instead of being dropped silently.",
  code: `let is_known = is_known_piece_kind(kind);
let wire_piece_kind = if is_known { kind } else { "unknown" };`, carries: () => piece(seen) });
const serve = nexus({ id: "serve", place: "daemon", fn: "live_stream::serve", file: `${CORE}daemon_ipc/live_stream.rs`,
  does: "Sleeps until a live frame is ready and writes it over the open daemon subscription socket, emitting an explicit gap notice if a subscriber falls behind.",
  why: "Pushing avoids polling overhead, and a slow client cannot stall the daemon or other listeners.",
  code: `delivery = live_sub.next() => {
    let is_gap = matches!(delivery, SubscriberDelivery::Gap { .. });
    write_with_timeout(&mut writer, &delivery.to_wire_json()).await?;`, carries: () => piece(seen) });
const append = lens({ id: "append", place: "bridge", fn: "LiveBridge.ingest_core_frame", file: `${RUST}live_stream.rs`,
  does: "Passes the incoming frame to self.wal.append_turn_frame, which writes it to that turn's .wal file, drops duplicate piece numbers, and attaches walKey and walOffset.",
  why: "Writing to disk before forwarding ensures output in progress survives closing or restarting Lens.",
  code: `match self.wal.append_turn_frame(
…
    Ok(AppendOutcome::Appended { wal_key, offset }) => {
        if let Some(obj) = frame.as_object_mut() {
            obj.insert("walKey".into(), json!(wal_key));
            obj.insert("walOffset".into(), json!(offset));
        }
…
    Ok(AppendOutcome::Duplicate) => {}`, carries: () => piece(stored) });
const fan = lens({ id: "fan", place: "bridge", fn: "ClientQueue.pop_next", file: `${RUST}socket_server.rs`,
  does: "Dequeues waiting live.* frames strictly ahead of normal RPC replies and 256 KiB history chunks.",
  why: "Active replies keep streaming smoothly even while a long chat history is downloading in the background.",
  code: `if let Some(frame) = st.live.pop_front() {
    return QueueItem::Frame(frame);
}
if let Some(entry) = st.responses.pop_front() {`, carries: () => piece(stored) });
const offset = lens({ id: "offset", place: "main", fn: "recordWalOffset", file: HOST,
  does: "Records the highest walOffset byte position received for each open walKey.",
  why: "After a temporary disconnect, Lens sends those offsets so the bridge replays only frames that arrived after them.",
  code: `const prev = walOffsets.get(walKey) ?? 0;
if (walOffset > prev) walOffsets.set(walKey, walOffset);`, carries: () => piece(stored) });
const broadcast = lens({ id: "broadcast", place: "main", fn: "createBridgeLiveHost.broadcast", file: MAIN,
  does: "Caches the open turn frame in main-process memory and forwards it over lens:bridge-live-event to every subscribed window.",
  why: "All open Lens windows share one connection to the bridge rather than opening separate streams.",
  code: `for (const wc of subscribers.keys()) {
…
    wc.send(EVENT_CHANNEL, payload);`, carries: () => ({ type: "event", event: "live.piece", data: piece(stored) }) });
const hub = lens({ id: "hub", place: "window", fn: "BridgeLiveHub.start", file: `${UI}bridgeChatReader.ts`,
  does: "Matches the frame to every open chat reader for that sessionId (and agentId when present) and calls reader.ingest.", why: "Only the matching chat view re-renders when output arrives for a session.",
  code: `for (const reader of this.readers.values()) {
  if (reader.sessionId !== sessionId) continue;
  if (agentId && reader.agentId && reader.agentId !== agentId) continue;
  delivered = true;
  if (reader.ingest(frame)) {
    this.notifySession(reader.agentId, reader.sessionId);`, carries: () => piece(stored) });
const table = lens({ id: "table", place: "window", fn: "BridgeTurnTable.addLiveFrame", file: `${UI}bridgeTurnTable.ts`,
  does: "Inserts the piece at its position defined by turnId and pieceSeq.",
  why: "Ordering by identifier rather than arrival time lets live pieces, replayed pieces, and saved history merge cleanly without duplicates.",
  carries: () => ({ turnId: "t-3", pieces: ["1", "2", "3", "4", "5 Hel"] }) });
const recorded = nexus({ id: "recorded", place: "daemon", fn: "CoreEventHub.publish_turn_recorded", file: `${CORE}core_events.rs`,
  does: "Emits live.turn_recorded once the finished turn has been saved permanently.",
  why: "Clients know the permanent PACT record is complete and safe to read on future loads.",
  carries: () => ({ event: "live.turn_recorded", sessionId: SESSION, turnId: "t-3", complete: true }) });
const unlink = lens({ id: "unlink", place: "bridge", fn: "LiveWal.complete_and_unlink", file: `${RUST}live_wal.rs`, end: "good",
  does: "Records in completed-turns.log that the turn is finished, using a synced temporary file that is renamed into place, and only then deletes the .wal file.",
  why: "The record is what keeps a finished turn closed. Without it, a late frame that arrives after a crash or restart could open the turn again.",
  code: `/// Atomically persist completion tombstones for a batch of completed turns in a single
/// \`temp + sync_data + rename + dir sync\` write BEFORE unlinking their \`.wal\` files.`, carries: () => ({ "completed-turns.log": "t-3" }) });
const BACK = [emit, publish, serve, append, fan, offset, broadcast, hub, table, recorded, unlink];

const status = lens({ id: "status", place: "window", fn: "BridgeCommandsClient.commandStatus", file: `${UI}bridgeCommands.ts`, end: "good",
  does: "Once the connection is back, Lens asks live.command.status about the original callId instead of sending the prompt again.",
  why: "Nexus keeps the outcome of every command it accepted, in memory and in its database, so Lens learns what happened instead of guessing.",
  carries: () => ({ method: "live.command.status", params: { callId: CALL }, answer: { found: true, status: "done" } }) });
const before = (steps: readonly FlowStep[], id: string) => steps.slice(0, steps.findIndex(step => step.id === id));

export const FLOWS: readonly Flow[] = [
  { id: "out", name: "The message goes out", steps: OUT, troubles: [
    { id: "changed", name: "Modified in transit", says: "A fault or another program between Lens and Nexus changes one word in the command.", steps: [...before(OUT, "verify"), { ...verify, id: "verify-refused", end: "refused",
      does: "verify_proof compares the recomputed digest with the signed digest, finds a mismatch, and rejects the command with target_digest_mismatch before the agent ever sees it.", why: "Nexus verifies every command itself, so a faulty or compromised bridge cannot silently change your prompt.",
      carries: ({ text, digest }) => ({ ...commandOf(`${text} And delete the rest.`), digest: { signed: digest, worked_out_again: "another one" }, refused: "target_digest_mismatch" }) }] },
    { id: "twice", name: "Sent twice", says: "The same command arrives a second time carrying the same callId.", steps: [...before(OUT, "once"), { ...once, id: "once-again", end: "good",
      does: "begin_command finds the recorded outcome for that callId with a matching digest and returns the original result immediately without running the command again.", why: "Retries never duplicate work for the agent, regardless of how many times the same command is replayed.",
      carries: () => ({ slot: "Completed", ok: true, callId: CALL, status: "done" }) }] },
    { id: "cut-before", name: "Connection lost before sending", says: "The bridge socket is already down before Lens writes the command.", steps: [...before(OUT, "sign"), lens({ id: "not-sent", place: "main", fn: "createBridgeLiveClient.request", file: HOST, end: "refused",
      does: "createBridgeLiveClient.request sees no open socket and throws not_sent immediately without writing anything.", why: "Lens knows for certain Nexus never received the message, so you can safely send it again.",
      code: `if ((isCommand || needsOperatorProof) && (!liveSocket || liveSocket.destroyed)) {
  throw new BridgeRequestError(
    "The bridge is not connected; the command was not sent",
    "not_sent",
  );
}`, carries: () => ({ status: "not_sent", callId: CALL }) })] },
    { id: "cut-after", name: "Connection lost after sending", says: "The bridge socket drops after Lens writes the command and before a reply arrives.", steps: [...before(OUT, "verify"), lens({ id: "unknown", place: "main", fn: "clearPending", file: HOST,
      does: "clearPending rejects the waiting call with unknown rather than claiming it failed.", why: "Treating an uncertain delivery as failed could cause a resend that runs the work twice; instead, Lens checks what happened next.",
      code: `req.reject(
  new BridgeRequestError(
    "Outcome is not known: the bridge connection closed before Nexus answered",
    "unknown",
  ),
);`, carries: () => ({ status: "unknown", callId: CALL }) }), status] },
  ] },
  { id: "back", name: "The answer comes back", steps: BACK, troubles: [
    { id: "reload", name: "Reload the window", says: "You reload the Lens window while an agent is mid-reply.", steps: [...before(BACK, "hub"), lens({ id: "catchup", place: "main", fn: "buildSubscriberCatchup", file: MAIN,
      does: "buildSubscriberCatchup in electron/bridgeLiveHost.cjs sends the open turn frames cached in the main process to the freshly loaded window inside the catch-up snapshot.", why: "The main process does not reload with the window, so the window can be filled again without asking Nexus.",
      code: `openTurns.push({
  sessionId: entry.sessionId,
  …
  turnId: entry.turnId,
  startedAt: entry.startedAt,
  ended: entry.ended,
  …
  frames: [...entry.frames],
});`, carries: () => ({ type: "subscribed", snapshot: { data: { openTurns: [{ sessionId: SESSION, turnId: "t-3", ended: false, frames: ["1", "2", "3", "4", "5"] }] } } }) }), { ...table, end: "good" }] },
    { id: "restart", name: "Restart Lens", says: "You close Lens completely while an agent is mid-reply and reopen it.", steps: [...before(BACK, "fan"), lens({ id: "subscribe", place: "main", fn: "runSession", file: HOST,
      does: "Lens sends live.subscribe without any offsets, because it has not read anything yet. LiveBridge.subscribe_client then replays every saved frame of the open turns and continues with the live ones.", why: "If only the connection had dropped, Lens would send the offsets it remembers and receive just the frames after them.",
      code: `const fromOffsets: Record<string, number> = {};
for (const [k, v] of walOffsets.entries()) fromOffsets[k] = v;`, carries: () => ({ method: "live.subscribe", params: {} }) }),
      lens({ id: "replay", place: "bridge", fn: "LiveBridge.subscribe_client", file: `${RUST}live_stream.rs`,
        does: "Fixes a cutoff number, replays every saved .wal frame of the open turns up to it, and continues with live frames from the next number.", why: "The agent kept working while Lens was closed. The shared cutoff makes sure that no piece is missing and none arrives twice.",
        carries: () => ({ subscribed: true, cutoffSeq: 640, replay: [{ walKey: `${SESSION}:t-3`, frames: ["1", "2", "3", "4", "5"], nextOffset: 1184 }] }) }), { ...table, end: "good" }] },
  ] },
];

/** The same page as plain text, for whoever reads without a screen: a model, a search, a terminal. */
export function flowAsText(): string {
  const say = (step: FlowStep, at: number) => [`${at + 1}. \`${step.fn}\` (${step.repository}, \`${step.file}\`), in: ${PLACES.find(place => place.id === step.place)!.name}`, `   ${step.does}`,
    step.why && `   Why: ${step.why}`, step.code && `\n${step.code.split("\n").map(line => `       ${line}`).join("\n")}\n`].filter(Boolean).join("\n");
  return ["# How a message gets to an agent and how the answer comes back", "Example values are made up. Function names, files and code are those of Lens and Nexus.",
    ...FLOWS.flatMap(flow => [`## ${flow.name}`, ...flow.steps.map(say), ...flow.troubles.flatMap(trouble => [`### ${trouble.name}`, trouble.says,
      `Up to there as above. Then:`, ...trouble.steps.filter(step => !flow.steps.includes(step)).map(say)])])].join("\n\n");
}
