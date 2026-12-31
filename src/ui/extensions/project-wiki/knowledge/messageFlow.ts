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
const proofOf = (digest: string) => ({ daemonBootId: "boot-9", action: "live.command", targetDigest: digest, nonce: "once-only", issuedAtMs: "now", attestation: "Nexus registered this key for this process", sig: "Ed25519 signature" });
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
const run = lens({ id: "command", place: "window", fn: "BridgeCommandsClient.promptChat", file: `${UI}bridgeCommands.ts`,
  does: "Lens gives the Nexus SDK your text, the agent and session IDs, and the message ID. The SDK uses the message ID as the callId for chat.prompt.",
  why: "The session ID keeps the message tied to the conversation you chose.",
  code: `const callId = input.clientMessageId.trim();
…
return this.tellArrival(input, callId, () => this.agentCall(callId, false, binding =>
  new Agent(binding, { agentId, name, sessionId }).send(text, callId)));`, carries: ({ text }) => commandOf(text) });
const preload = lens({ id: "preload", place: "window", fn: "openNexus", file: "electron/preload.cjs",
  does: "When a window connects, Electron gives it a grant, a temporary permission with its own ID. The window sends that ID with each request over the lens:nexus channel.",
  why: "Electron can tell whether the request belongs to this window and whether the grant is still valid.",
  code: `openNexus: (generation, bytes) => ipcRenderer.invoke("lens:nexus", generation, bytes),`, carries: ({ text }) => ({ mode: "query", method: "live.command", params: commandOf(text) }) });
const allow = lens({ id: "allow", place: "main", fn: "nexusWindows.dispatch", file: "electron/nexusPort.cjs",
  does: "Electron checks the window and its grant. For a prompt it checks the agent and session against the roster Nexus supplied for that grant.",
  why: "A name alone cannot tell Electron which session should receive your message.",
  code: `if (call.method === "live.command" && roster !== scope.rows.get("Agent")) return false;
…
return sdk.permits(call, { capabilities: scope.nexus.capabilities, lookup }) &&
  (call.method !== "live.command" || bound);`, carries: ({ text }) => commandOf(text) });
const sign = lens({ id: "sign", place: "main", fn: "createOperatorSigner.proof", file: "src/host/operatorProof.ts",
  does: "Lens signs every request it makes on your behalf, including reads and subscriptions. For a chat prompt, it first signs the command itself.",
  why: "The signature covers a SHA-256 fingerprint of the command, the action, the ID of the running daemon and the time. A fresh random value called a nonce lets Nexus reject a reused signature.",
  code: `const targetDigest = canonicalTargetDigest(target);
const nonce = randomUUID();
const issuedAtMs = Date.now();
const bytes = ["nexus-operator-proof-v1", daemonBootId, action, targetDigest, nonce, issuedAtMs].join("\\n");
const sig = sign(null, Buffer.from(bytes), pair.privateKey).toString("base64");`, carries: signed });
const frame = lens({ id: "frame", place: "main", fn: "sdkDesktopProof", file: "src/host/nexusSocket.ts",
  does: "The SDK asks Electron to sign the whole call, including the signed command, with a fresh nonce. It sends the call directly to Nexus.",
  why: "Electron checks that the same daemon is still running. Nexus checks that the sending process registered the signing key.",
  code: `const endpoint = await nexusEndpoint(home);
if (endpoint.daemonBootId !== daemonBootId) throw unreached();
const att = await enrollDesktop(endpoint);
return desktopSigner.proof(att, action, target);`,
  carries: example => ({ call: { mode: "query", method: "live.command", params: signed(example) },
    operatorProof: { action: "daemon.ipc", targetDigest: "fingerprint of the entire call", nonce: "another nonce", sig: "Ed25519 signature" } }) });
const verify = nexus({ id: "verify", place: "daemon", fn: "verified_proof", file: `${CORE}daemon_ipc/live_command.rs`,
  does: "After checking the sending process and the signature on the whole call, Nexus checks the command inside it.",
  why: "Nexus calculates the fingerprint again. Changing even one word makes the signature fail.",
  code: `let digest = canonical_target_digest(target);
state.operator_proofs.verify_proof(&proof, action, &digest, now())?;`, carries: ({ text, digest }) => ({ ...commandOf(text), digest: { signed: digest, worked_out_again: digest } }) });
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
const OUT = [send, run, preload, allow, sign, frame, verify, once, queue, prompt];

const piece = (more: object = {}) => ({ event: "live.piece", sessionId: SESSION, turnId: "t-3", pieceSeq: 5, pieceKind: "text", text: "Hel", ...more });
const seen = { bootId: "boot-9", liveSeq: 812 }, stored = { ...seen, bridgeSeq: 640, walKey: "37b1f92c6d1dd35600222e03" };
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
  does: "Folds the incoming frame into the bounded in-memory running turn state via self.wal.apply_frame and attaches walKey.",
  why: "Keeping only the live turn's current text, tool calls, and questions in memory avoids disk WAL churn while keeping reconnecting views up to date until PACT records the turn.",
  code: `if let AppendOutcome::Appended { wal_key } = self.wal.apply_frame(
…
    if let Some(obj) = frame.as_object_mut() {
        obj.insert("walKey".into(), json!(wal_key));
    }`, carries: () => piece(stored) });
const fan = lens({ id: "fan", place: "bridge", fn: "ClientQueue.pop_next", file: `${RUST}socket_server.rs`,
  does: "Dequeues waiting live.* frames strictly ahead of normal RPC replies and 256 KiB history chunks.",
  why: "Active replies keep streaming smoothly even while a long chat history is downloading in the background.",
  code: `if let Some(frame) = st.live.pop_front() {
    return QueueItem::Frame(frame);
}
if let Some(entry) = st.responses.pop_front() {`, carries: () => piece(stored) });
const cache = lens({ id: "cache", place: "main", fn: "createBridgeLiveHost.recordLiveEvent", file: MAIN,
  does: "Electron adds this piece to the open turn it keeps in memory.",
  why: "When you reload a window, Electron can show the reply so far while the agent keeps working.",
  code: `if (eventName === "live.piece") {
  ingestOpenTurnFrame(data, undefined);
  return;
}`, carries: () => piece(stored) });
const broadcast = lens({ id: "broadcast", place: "main", fn: "createBridgeLiveHost.broadcast", file: MAIN,
  does: "Forwards the cached open turn frame over lens:bridge-live-event to every subscribed window.",
  why: "All open Lens windows share one connection to the bridge.",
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
const unlink = lens({ id: "unlink", place: "bridge", fn: "LiveWal.remove_turn", file: `${RUST}live_wal.rs`, end: "good",
  does: "Removes the turn's in-memory entry once PACT confirms the finished turn is recorded.",
  why: "No live-wal files are kept on disk; once a turn is permanently recorded in PACT, the running state is dropped cleanly from memory.",
  code: `pub fn remove_turn(&self, session_id: &str, helper_id: Option<&str>, turn_id: &str) -> bool {
    let key = Self::turn_key(session_id, helper_id, turn_id);
    let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
    st.turns.remove(&key).is_some()
}`, carries: () => ({ "live_wal": "removed t-3" }) });
const BACK = [emit, publish, serve, append, fan, cache, broadcast, hub, table, recorded, unlink];

const status = lens({ id: "status", place: "window", fn: "withConfirmation.confirmed", file: "src/plugin/lensTransport.ts", end: "good",
  does: "Lens asks Nexus what happened to the original callId. In this example Nexus confirms delivery.",
  why: "If the answer is still uncertain, Lens lets you decide whether to resend.",
  code: `const status = await bridgeLive.request?.("live.command.status", { callId }).catch(() => undefined);`,
  carries: () => ({ method: "live.command.status", params: { callId: CALL }, answer: { found: true, status: "done" } }) });
const before = (steps: readonly FlowStep[], id: string) => steps.slice(0, steps.findIndex(step => step.id === id));

export const FLOWS: readonly Flow[] = [
  { id: "out", name: "The message goes out", steps: OUT, troubles: [
    { id: "changed", name: "Modified in transit", says: "A fault or another program between Lens and Nexus changes one word in the command.", steps: [...before(OUT, "verify"), { ...verify, id: "verify-refused", end: "refused",
      does: "verify_proof compares the recomputed digest with the signed digest, finds a mismatch, and rejects the command with target_digest_mismatch before the agent ever sees it.", why: "Nexus checks the contents before passing your message to the agent.",
      carries: ({ text, digest }) => ({ ...commandOf(`${text} And delete the rest.`), digest: { signed: digest, worked_out_again: "another one" }, refused: "target_digest_mismatch" }) }] },
    { id: "twice", name: "Sent twice", says: "Lens signs a retry with a fresh nonce and the original callId.", steps: [...before(OUT, "once"), { ...once, id: "once-again", end: "good",
      does: "begin_command finds the recorded outcome for that callId with a matching digest and returns the original result immediately without running the command again.", why: "The callId identifies the same message even though the retry has a fresh signature.",
      carries: () => ({ slot: "Completed", ok: true, callId: CALL, status: "done" }) }] },
    { id: "cut-before", name: "Connection lost before sending", says: "The window loses its grant before Electron can send the prompt.", steps: [...before(OUT, "allow"), lens({ id: "not-sent", place: "main", fn: "nexusWindows.dispatch", file: "electron/nexusPort.cjs", end: "refused",
      does: "Electron refuses the old grant before writing to Nexus.", why: "Lens needs a fresh roster on the new grant to check the agent and session again.",
      code: `if (!current() || !(bytes instanceof Uint8Array) || bytes.length > 65536) return "not_reached";`, carries: () => ({ status: "not_sent", callId: CALL }) })] },
    { id: "cut-after", name: "Connection lost after sending", says: "The connection to Nexus drops after Lens sends the command but before it receives a reply.", steps: [...before(OUT, "verify"), lens({ id: "unknown", place: "window", fn: "withConfirmation", file: "src/plugin/lensTransport.ts",
      does: "Lens marks the outcome as unknown.", why: "Nexus may already have accepted the prompt. Lens checks the original callId before trying again.",
      code: `const reply = await openNexus(generation, bytes).catch(() => "unknown" as const);`, carries: () => ({ status: "unknown", callId: CALL }) }), status] },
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
      does: "Lens signs a new live.subscribe request and sends it to the running bridge.",
      why: "After a restart, Lens needs the current state of each open turn.",
      code: `const body = { method: "live.subscribe", params };
void proof("bridge.connect", body).then(signed => {`, carries: () => ({ method: "live.subscribe", params: {} }) }),
      lens({ id: "replay", place: "bridge", fn: "LiveBridge.subscribe_client", file: `${RUST}live_stream.rs`,
        does: "The bridge takes a snapshot of the open turns it holds in memory. It includes the same frames in replay for older readers.",
        why: "One sequence number marks where the snapshot ends and new live updates begin. If a turn grew too large to keep in full, the bridge marks it as truncated.",
        code: `let cutoff_seq = self.bridge_seq.load(Ordering::SeqCst);
let open_turns = self.wal.snapshot_all();
…
let sub_id = self.hub.register_live(queue, cutoff_seq + 1);`,
        carries: () => ({ subscribed: true, cutoffSeq: 640,
          snapshot: { data: { openTurns: [{ sessionId: SESSION, turnId: "t-3", ended: false, frames: [piece(stored)] }] } },
          replay: [{ walKey: stored.walKey, turnId: "t-3", frames: [piece(stored)] }] }) }), { ...table, end: "good" }] },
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
