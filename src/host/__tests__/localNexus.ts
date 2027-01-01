// A Nexus on this computer, as Lens finds it: the endpoint files, the local socket, the Gateway and the views on its
// people. Storage, with the inbox of agents' messages, is the real plugin program where LENS_PLUGIN_BIN names it, else its stand-in. Messages follow the daemon's rules: one number is done once, a refused
// number stays refused, and what was taken stays readable.
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttp } from "node:http";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import { realWorker } from "@/stores/threads/__tests__/realWorker";
import { LensStoreError, type LensRow } from "@/threads/storage/transport";
import { INCOMING_SCHEMA, keepIncoming } from "./incomingMessages";

export const PERSON = "h_" + "1".repeat(32);
export const agentId = (letter: string) => "a_s_" + letter.repeat(32);
export type Message = {
  messageId: string; kind: "dm"; fromName: string; fromAgentId: string | null; toName: string | null; toAgentId: string | null;
  body: string; createdAt: number; metadataJson: string; provenanceJson: string; summary: null; key?: string; answers?: string[];
};
type Frame = { operatorProof?: { action: string }; requestId: string; token: string; caller?: LensRow; call: { mode: string; method?: string; kind?: string; idempotencyKey?: string; params: any } };
type Command = { request: string; result?: LensRow; error?: { code: number; message: string } };

/** A message as the hook message.accepted tells it. */
type Told = { messageId: string; from: { id: string }; to: { ids: string[] }; answers: string[]; body: string; createdAt: number };
/** The calls of the plugin, without a program. */
function standIn() {
  const store = guardedStore(["threads.sql", "reviews.sql"].map(name =>
    readFileSync(join(__dirname, "../../../storage/sqlite", name), "utf8")).join("\n") + INCOMING_SCHEMA);
  const client = store.client("operator");
  return {
    async invoke(method: string, { expectedSeq: _position, ...args }: any): Promise<unknown> {
      if (method === "tables") return { subject: args.subject, mutationId: args.mutationId, revision: args.expectedRevision + 1, seq: 0, bootEpoch: "boot-1" };
      return method === "receipt" ? client.receipt(args.mutationId) : client[method as "read" | "batch" | "changes"](args);
    },
    rows: store.rows, restart: store.restart, close() {},
    async keep(messages: Told[]) {
      for (const { messageId, from, to, answers, body, createdAt } of messages) {
        await keepIncoming(client, { messageId, from: from.id, to: to.ids[0]!, answers, body, at: createdAt });
      }
    },
  };
}
function program() {
  const worker = realWorker();
  return { ...worker, rows(table: string) {
    const all: LensRow[] = [];
    for (;;) {
      const page = worker.inspect("read", { subject: "test", table, offset: all.length, orderBy: [{ col: "insertion_order" }] });
      all.push(...page.rows as LensRow[]);
      if (!page.truncated) return all;
    }
  } };
}

export async function localNexus({ tellsAnswers = true, plugin = true, keeps = true }: { tellsAnswers?: boolean; plugin?: boolean; keeps?: boolean } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "lens-nexus-")));
  const worker = process.env.LENS_PLUGIN_BIN ? program() : standIn();
  const agents = new Map<string, string>([[agentId("a"), "Igor"], [agentId("b"), "Kate"]]);
  const calls: { method: string; tool?: string; table?: string; operation?: string }[] = [];
  const http: string[] = [];
  const messages: Message[] = [];
  const commands = new Map<string, Command>();
  const state = { boot: 1, rosterNode: "local", liveBoot: null as string | null, up: true, plugin, tellsAnswers, keeps, refuse: null as string | null, silent: false, holdMs: 0 };
  let clock = 0;
  const now = () => (clock = Math.max(clock + 1, Date.now()));

  const db = new DatabaseSync(join(home, "nexus.db"));
  db.exec(`CREATE TABLE identities_directory_v1(agent_id, name, tier, status);
    CREATE TABLE identities_metadata_v1(agent_id, metadata_json);`);
  const person = (id: string, name: string, tier: string, role?: string) => {
    db.prepare("INSERT INTO identities_directory_v1 VALUES (?, ?, ?, 'active')").run(id, name, tier);
    if (role) db.prepare("INSERT INTO identities_metadata_v1 VALUES (?, ?)").run(id, JSON.stringify({ role }));
  };
  // A fresh Nexus says "admin" and gives no role.
  person(PERSON, "Owner", "admin");
  for (const [id, name] of agents) person(id, name, "agent");
  mkdirSync(join(home, "plugins"));

  // What the plugin has to be told stays until it has it. After each of its writes whoever listens is told, without what it was.
  const owed: Told[] = [];
  const hearing = new Set<Socket>();
  let handing: Promise<void> = Promise.resolve();
  const frame = (value: object) => {
    const body = Buffer.from(JSON.stringify(value));
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    return Buffer.concat([head, body]);
  };
  const saved = (savedPosition: number | null) => hearing.forEach(socket => socket.write(frame({ event: "data.saved", data: { changed: [{ plugin: "lens", names: [], savedPosition }] } })));
  function hand() {
    return handing = handing.then(async () => {
      if (!state.plugin || !owed.length) return;
      await worker.keep(owed.splice(0));
      saved(null);
    });
  }

  function take(message: Omit<Message, "messageId" | "kind" | "createdAt" | "provenanceJson" | "summary">) {
    const taken: Message = { messageId: "m_" + (messages.length + 1).toString(16).padStart(32, "0"), kind: "dm", summary: null,
      provenanceJson: "{}", createdAt: now(), ...message };
    messages.push(taken);
    appendFileSync(join(home, "transport.db-wal"), "x");
    if (state.keeps && taken.fromAgentId?.startsWith("a_") && taken.toAgentId?.startsWith("h_")) {
      owed.push({ messageId: taken.messageId, from: { id: taken.fromAgentId }, to: { ids: [taken.toAgentId] }, body: taken.body, createdAt: taken.createdAt,
        answers: state.tellsAnswers ? taken.answers ?? [] : [] });
      void hand();
    }
    return taken;
  }

  function send(kind: string, key: string | undefined, params: any, caller: LensRow) {
    const id = JSON.stringify([kind, caller.sessionId, key]);
    const request = JSON.stringify([caller.name, params]);
    const known = key === undefined ? undefined : commands.get(id);
    if (known) {
      if (known.request !== request) throw { code: -32602, message: "idempotency key already belongs to a different command request" };
      if (known.error) throw known.error;
      return known.result!;
    }
    const command: Command = { request };
    if (key !== undefined) commands.set(id, command);
    const to = String(params.to?.agentId ?? "");
    const reason = state.refuse ?? (agents.has(to) ? null : "agent id " + to + " not found");
    if (reason) throw command.error = { code: -32003, message: reason };
    // The bus knows a message by its number for as long as it keeps it.
    const number = params.idempotencyKey ?? key;
    const before = messages.find(message => number && message.key === number);
    const message = before ?? take({ fromName: String(caller.name), fromAgentId: PERSON, toName: agents.get(to)!, toAgentId: to,
      body: params.body, metadataJson: JSON.stringify(params.metadata ?? {}), key: number });
    return command.result = { messageId: message.messageId };
  }

  async function answer({ call, token, caller }: Frame): Promise<LensRow> {
    if (token !== "endpoint-" + state.boot) throw { code: -32001, message: "stale endpoint" };
    const method = call.method ?? call.kind!;
    calls.push({ method, ...(method === "plugin.mcp.call_tool" ? { tool: call.params.tool, table: call.params.arguments.table, operation: call.params.arguments.operation } : {}) });

    if (method === "plugin.mcp.call_tool") {
      if (!state.plugin) throw { code: -32003, message: "plugin tool not found" };
      if (!state.keeps && call.params.arguments.table === "incoming_messages") return { result: { refused: "unknown table", kind: "invalid_params" } };
      try {
        return { result: await worker.invoke(call.params.tool.slice("lens__".length) as never, call.params.arguments) as LensRow };
      } catch (error) {
        if (error instanceof LensStoreError) return { result: { refused: error.message, kind: error.kind } };
        throw error;
      }
    }
    if (call.mode === "command" && !state.up) throw new TypeError("gone");
    if (call.mode === "command" && method === "message.post.send") return send(method, call.idempotencyKey, call.params, caller!);
    if (method === "local.messages.page") {
      const { kind, participant, peer, afterCreatedAt, afterMessageId, since, limit = 50, ascending, messageId } = call.params;
      const about = (who: string) => (m: Message) => m.fromAgentId === who || m.toAgentId === who;
      const found = messages.filter(m => (!kind || m.kind === kind) && (!participant || about(participant)(m)) && (!peer || about(peer)(m))
        && (!messageId || m.messageId === messageId) && (since === undefined || m.createdAt >= since)
        && (afterCreatedAt === undefined || m.createdAt > afterCreatedAt || (m.createdAt === afterCreatedAt && m.messageId > (afterMessageId ?? "￿"))));
      if (!ascending) found.reverse();
      return { items: found.slice(0, limit).map(({ key: _key, answers: _answers, ...row }) => row) };
    }
    if (method === "agents.roster") return {
      daemonBootId: "stream-" + state.boot, nodeId: state.rosterNode,
      livePosition: { bootId: state.liveBoot ?? "stream-" + state.boot, liveSeq: 0 },
      agents: Array.from(agents.keys(), agentId => ({ agentId, computer: "local", kind: "agent" })),
    };
    if (method === "agent.show") {
      const name = agents.get(call.params.agentId);
      if (!name) throw { code: -32003, message: "not found" };
      return { agent: { agentId: call.params.agentId, name } };
    }
    throw { code: -32601, message: "unknown method " + method };
  }

  const sockets = new Set<Socket>();
  const daemon = createServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let bytes = Buffer.alloc(0);
    socket.on("data", async chunk => {
      bytes = Buffer.concat([bytes, chunk as Buffer]);
      if (bytes.length < 4 || bytes.length < 4 + bytes.readUInt32BE(0)) return;
      const request: Frame = JSON.parse(bytes.subarray(4).toString("utf8"));
      if (request.call.method === "local.operator.proof.register") {
        const daemonBootId = "boot-" + state.boot;
        return void socket.end(frame({ version: 1, requestId: request.requestId, result: {
          daemonBootId, attestation: { daemonBootId, pubkey: request.call.params.pubkey, pid: process.pid,
            issuedAtMs: Date.now(), expiresAtMs: Date.now() + 600_000, sig: "fixture" },
        } }));
      }
      if (request.operatorProof?.action !== "daemon.ipc") return void socket.destroy();
      if (request.call.method === "events.subscribe") {
        hearing.add(socket);
        socket.on("close", () => hearing.delete(socket));
        return void socket.write(frame({ version: 1, requestId: request.requestId, result: { events: ["data.saved"] } }));
      }
      const reply = await answer(request).then(result => ({ result }), error => ({ error: { code: error.code ?? -32603, message: error.message } }));
      // Away for messages, before it has read them.
      if (request.call.mode === "command" && !state.up) return void socket.destroy();
      if (request.call.mode === "command") {
        if (state.holdMs) await new Promise(resolve => setTimeout(resolve, state.holdMs));
        // Done, and its word never arrives.
        if (state.silent) return void socket.destroy();
      }
      socket.write(frame({ version: 1, requestId: request.requestId, ...reply }));
    });
  });
  const socketPath = join(home, "daemon.sock");

  const gateway = createHttp((request, response) => {
    http.push(request.method + " " + request.url!.split("?")[0]);
    const url = new URL(request.url!, "http://x");
    const history = /^\/api\/v1\/dms\/([^/]+)\/history$/.exec(url.pathname);
    const agent = /^\/api\/v1\/agents\/([^/]+)$/.exec(url.pathname);
    const json = (status: number, body: unknown) => { response.writeHead(status, { "content-type": "application/json" }); response.end(JSON.stringify(body)); };
    if (history) {
      return json(200, messages.filter(m => [m.fromAgentId, m.toAgentId].includes(decodeURIComponent(history[1]!)))
        .map(m => ({ messageId: m.messageId, fromAgentId: m.fromAgentId, from: m.fromName, when: m.createdAt, body: m.body, cursor: { opaque: m.messageId } })));
    }
    if (agent) return json(200, { agent: { agentId: agent[1], name: agents.get(agent[1]!) } });
    if (url.pathname === "/api/v1/dms/recency") return json(200, { peers: [] });
    json(404, {});
  });
  await Promise.all([new Promise<void>(done => daemon.listen(socketPath, done)), new Promise<void>(done => gateway.listen(0, "127.0.0.1", done))]);
  const url = "http://127.0.0.1:" + (gateway.address() as { port: number }).port;

  const say = () => {
    writeFileSync(join(home, "daemon-ipc-endpoint.json"), JSON.stringify({ version: 1, nodeId: "local", path: socketPath, token: "endpoint-" + state.boot, daemonBootId: "boot-" + state.boot }));
    writeFileSync(join(home, "gateway.json"), JSON.stringify({ url }));
  };
  say();
  return {
    home, url, db, person, agents, calls, http, messages, commands, state, rows: worker.rows, take,
    /** What an agent sends with its normal reply. `to`: the message it answers, which only a newer Nexus passes on. */
    reply(from: string, body: string, to?: string) {
      return take({ fromName: agents.get(from) ?? from, fromAgentId: from, toName: "Owner", toAgentId: PERSON, body, metadataJson: "{}",
        ...(to ? { answers: [to] } : {}) });
    },
    /** The daemon starts again. It keeps what it took; `forgets`: its short memory of finished requests is over as well. */
    restart(forgets = false) {
      state.boot++;
      if (forgets) { commands.clear(); for (const message of messages) message.key = undefined; }
      worker.restart();
      hearing.forEach(socket => socket.destroy());
      say();
    },
    plugins(on: boolean) { state.plugin = on; if (on) void hand(); writeFileSync(join(home, "plugins", "registry.json"), JSON.stringify({ on, at: now() })); },
    reset() { calls.length = 0; http.length = 0; },
    async close() {
      for (const socket of sockets) socket.destroy();
      await Promise.all([new Promise(done => daemon.close(done)), new Promise(done => gateway.close(done))]);
      worker.close();
      db.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
