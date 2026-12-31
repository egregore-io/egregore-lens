// @vitest-environment node
// The host in the main process, over real files, the stand-in store and a stand-in Gateway.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LensStoreError } from "@/threads/storage/transport";
import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gatewayFixture } from "./__tests__/gatewayFixture";
import { INCOMING_SCHEMA, keepIncoming } from "./__tests__/incomingMessages";
import manifest from "../../plugins/lens.action-board/lens-plugin.json";
import { guardedStore } from "@/stores/threads/__tests__/guardedStore";
import { readCommentMessage } from "@/threads/commentMessage";
import { encodeReply } from "@/threads/replyEnvelope";
import { discussionHistory } from "./discussionHistory";
import type { Incoming, Messages } from "./nexusMessages";
import { sharedDiscussionsHost } from "./sharedDiscussionsHost";

const GATEWAY = "http://127.0.0.1:47000";
const human = "h_" + "a".repeat(32);
const TOKEN = "made-up-operator-token";
const AGENT = { agent_id: "agent", label: "Agent",
  recipient: { project_id: "", kind: "direct-agent:lens.nexus", source: GATEWAY, target_id: JSON.stringify(["agent", null]) } };
const running = new Set<() => void>();
afterEach(() => { running.forEach(stop => stop()); running.clear(); });

function world({ refuse = () => false as boolean, fails = (() => undefined) as () => Response | Promise<Response> | undefined } = {}) {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), "lens-host-")));
  running.add(() => rmSync(folder, { recursive: true, force: true }));
  mkdirSync(path.join(folder, "work"));
  const file = path.join(folder, "work", "notes.md");
  writeFileSync(file, "# Notes\n\nCheck the totals\n");
  const nexus = guardedStore(["threads.sql", "reviews.sql"].map(name => readFileSync(path.resolve(__dirname, "../../storage/sqlite", name), "utf8")).join("\n") + INCOMING_SCHEMA);
  const state = { localGateway: undefined as string | undefined, daemonBootId: "first", authorId: human, board: "todo", gateway: GATEWAY as string | null, token: TOKEN as string | null, silent: false,
    look: null as (() => Promise<never>) | null, lookAfter: 0 };
  const asked = { slow: null as Promise<void> | null, signals: [] as AbortSignal[], taken: null as ((route: string) => void) | null };
  const gatewayListeners = new Set<() => void>();
  const client = nexus.client("human:operator");
  /** The store as the Gateway serves it to the operator. */
  async function stored(route: string, url: URL, init: RequestInit) {
    const failed = fails();
    if (failed) return failed;
    if (refuse()) return Response.json({ error: { code: "invalid_params", message: "no such column: address" } }, { status: 400 });
    const query = Object.fromEntries([...url.searchParams].map(([key, value]) => [key, /^\d+$/.test(value) ? Number(value) : value]));
    try {
      return Response.json(await (route === "read" ? client.read(JSON.parse(String(init.body))) : route === "batch" ? client.batch(JSON.parse(String(init.body)))
        : route === "changes" ? client.changes(query as never) : client.receipt(decodeURIComponent(route.split("/")[1]))));
    } catch (error) {
      const { message, kind, data } = error as { message: string; kind: string; data: object };
      return Response.json({ error: { ...data, code: kind, message } }, { status: 409 });
    }
  }
  // The person's messages, as Nexus keeps them and tells them.
  const messages: Incoming[] = [];
  let inbox: Promise<unknown> = Promise.resolve();
  const say = (from: string, to: string, body: string, number: string | null = null) => {
    const messageId = "m" + (messages.length + 1);
    const at = Math.max(Date.now(), (messages.at(-1)?.at ?? 0) + 1);
    messages.push({ messageId, fromAgentId: from, from: null, toAgentId: to, body, at, answers: [], number });
    if (from !== human) inbox = inbox.then(() => keepIncoming(client, { messageId, from, to, body, at }));
    return messageId;
  };
  const nexusMessages: Messages = {
    name: async () => null,
    send: async ({ agentId, text, number }) => ({ state: "sent", messageId: messages.find(message => message.number === number)?.messageId ?? say(human, agentId, text, number) }),
    find: async ({ number }) => messages.find(message => message.number === number)?.messageId ?? null,
    async after(person, { at, messageId }) {
      const rows = messages.filter(row => [row.fromAgentId, row.toAgentId].includes(person) && (row.at > at || (row.at === at && messageId !== undefined && row.messageId > messageId)));
      return { messages: rows, more: false };
    },
  };
  const reads: string[] = [];
  const fakeFetch = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    if ((init.headers as Record<string, string>).Authorization !== "Bearer " + state.token) return new Response("{}", { status: 401 });
    const route = url.pathname.split("/api/v1/lens/store/")[1];
    if (route !== undefined) {
      asked.signals.push(init.signal!);
      const answer = await stored(route, url, init);
      asked.taken?.(route);
      // Like the real one: a request that is given up does not wait for its answer.
      if (asked.slow) await Promise.race([asked.slow, new Promise((_, reject) => {
        const giveUp = () => reject(new Error("aborted"));
        if (init.signal!.aborted) giveUp(); else init.signal!.addEventListener("abort", giveUp);
      })]);
      return answer;
    }
    reads.push(url.pathname);
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const traces: unknown[] = [];
  const warned: string[] = [];
  const tickets = () => ({ id: "ticket", ref: "T-1", egregoreProjectId: "p", status: state.board, updatedAt: 1 });
  const link = { id: "link", project_id: "p", kind: "nexus-agent", source: GATEWAY, target_id: "agent", provider_id: null, integration_id: null };
  const invoke = async (command: string, args: Record<string, unknown>) => {
    switch (command) {
      case "logs.append_nexus_events": traces.push(...args.entries as unknown[]); return {};
      case "projects.list_projects": return { projects: [{ id: "p" }] };
      case "projects.get_project": return { project: { id: args.project_id }, runtime_links: [link],
        resources: [{ project_id: "p", kind: "folder", path: path.join(folder, "work"), role: null, metadata: {} }] };
      case "board.item_get": return tickets();
      case "board.items_list": return { items: [tickets()] };
      case "projects.action_columns_list": return { project_scope: "p", columns: [
        { id: "todo", project_scope: "p", kind: "not_started" }, { id: "done", project_scope: "p", kind: "done" }] };
      // Python keeps each one until it is told that it is done.
      case "board.discussion_outcomes":
        if (args.done) {
          if (outcomes.lose) throw new Error("lost acknowledgement");
          outcomes.rows = outcomes.rows.filter(event => event.id !== args.done);
        }
        return structuredClone(outcomes.rows);
      case "board.discussion_relinks": {
        if (args.done) relinks.splice(relinks.findIndex(({ id }) => id === args.done), 1);
        return structuredClone(relinks);
      }
      default: throw new Error("Not asked for here: " + command);
    }
  };
  const outcomes = { lose: false, rows: [] as { id: string; kind: string; key: string; state: string; ref: string; projectId: string; at: number; body?: string }[] };
  const relinks: { id: string; former: object; next: object }[] = [];
  const relink = (id: string, from: string, to: string) => {
    const { project_id, kind, source } = link;
    relinks.push({ id, former: { project_id, kind, source, target_id: from }, next: { project_id, kind, source, target_id: to } });
  };
  const placements = vi.fn();
  const start = (platform: NodeJS.Platform = "linux", more: { storage?: typeof gatewayFixture; lastNumber?: number } = {}) => {
    const host = sharedDiscussionsHost({ storage: gatewayFixture, invoke, warn: event => warned.push(event), dataHome: path.join(folder, "lens"),
      boardManifest: manifest, fetch: fakeFetch, person: async () => ({ id: state.authorId, name: null }), messages: nexusMessages, platform, replyPlacement: placements,
      ...more,
      async gateway() {
        if (state.silent) throw new Error("Nobody answers");
        if (state.look && state.lookAfter-- <= 0) return state.look();
        return state.gateway === null ? null : { url: state.gateway, localGateway: state.localGateway, token: state.token, daemonBootId: state.daemonBootId };
      },
      onGatewayChange(listener) { gatewayListeners.add(listener); return () => { gatewayListeners.delete(listener); }; } });
    host.start();
    running.add(host.stop);
    return host;
  };
  /** The person's Send, as the window makes it, and the ID that an answer names. */
  async function send(host: ReturnType<typeof start>, threadId: string, body: string) {
    const entry = await host.comments.append(threadId, { kind: "ask", body });
    const { recipients: [sent] } = await host.comments.deliver!(entry.id, { recipients: [AGENT] });
    expect(sent!.state).toBe("sent");
    const { message_id } = sent as { message_id: string };
    const text = messages.find(message => message.messageId === message_id)!.body;
    return { entry, message_id, text, id: readCommentMessage(text)!.payload.id as string };
  }
  const tell = () => gatewayListeners.forEach(listener => listener());
  return { placements, outcomes, nexus, state, asked, tell, gatewayListeners, start, send, say, file, warned, reads, folder, traces, relinks, relink };
}
const connected = (host: { visit(): unknown }) => vi.waitFor(() => expect(host.visit()).not.toBeNull(), { timeout: 8000 });
const comment = (file: string) => ({ kind: "file", v: 1, path: file, startLine: 1, endLine: 1, block: "paragraph", anchor: "x" }) as never;
const bodies = async (host: ReturnType<ReturnType<typeof world>["start"]>, threadId: string) =>
  (await host.comments.listEntries(threadId)).entries.map(({ body, author, address }) => [address, author.label, body]);

describe("the host of the shared discussions", () => {
  it("takes a comment on a ticket and on a file to an agent, and the answers back, once each", async () => {
    const { start, send, say, file, nexus, warned } = world();
    const host = start();
    await connected(host);
    const changed = vi.fn();
    const onTicket = await host.comments.openThread({ kind: "task", v: 1, taskId: "ticket" } as never);
    running.add(host.comments.subscribeSubject!({ kind: "task", taskId: "ticket" }, changed));
    const onFile = await host.comments.openThread(comment(file));
    const first = await send(host, onTicket.id, "Check the totals");
    say("agent", human, encodeReply(first.id, "task", "They add up", first.message_id, first.entry.address));
    await vi.waitFor(async () => expect(await bodies(host, onTicket.id)).toEqual([["TH-1:001", "User", "Check the totals"], ["TH-1:001:001", "Agent", "They add up"]]),
      { timeout: 8000 });
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    const second = await send(host, onFile.id, "And here?");
    say("agent", human, "Just chatting");
    say("agent", human, encodeReply(second.id, "file", "Here too", second.message_id, second.entry.address));
    await vi.waitFor(async () => expect((await bodies(host, onFile.id)).map(([, , body]) => body)).toEqual(["And here?", "Here too"]), { timeout: 8000 });
    expect(nexus.rows("comment_entries")).toHaveLength(4);
    expect(warned).toEqual([]);
  }, 20_000);

  it("goes on after the highest former number, on tickets and on pages, and never counts back", async () => {
    const { start, folder, nexus } = world();
    const page = path.join(folder, "work", "pier.html");
    writeFileSync(page, "<h1>Pier</h1>");
    const ticket = { kind: "task", v: 1, taskId: "ticket" } as never;
    const host = start("linux", { lastNumber: 671 });
    await connected(host);
    expect((await host.comments.openThread(ticket)).ref).toBe("TH-672");
    host.stop();
    const again = start("linux", { lastNumber: 671 });
    await connected(again);
    expect((await again.comments.openThread(ticket)).ref).toBe("TH-673");
    expect(nexus.rows("ref_counters").filter(row => row.name === "thread")).toEqual([{ name: "thread", value: 673 }]);
    again.stop();
    // Written to in the former store meanwhile (scripts/former-comments.mjs).
    const later = start("linux", { lastNumber: 700 });
    await connected(later);
    expect((await later.comments.openThread(comment(page))).ref).toBe("TH-701");
  }, 20_000);

  it("takes a pin on a page to an agent and the answer back, also after a new start, and closes and reopens it", async () => {
    const { start, send, say, folder, nexus, warned } = world();
    const page = path.join(folder, "work", "pier.html");
    writeFileSync(page, "<h1>Pier</h1>");
    const host = start();
    await connected(host);
    const { file_id: fileId, project_id: projectId } = await host.reviews.open!({ path: page });
    const ref = { fileId, projectId };
    const pinned = await host.reviews.note!(ref, { version: 1, page: 1, rect: [0.1, 0.1, 0.2, 0.2], body: "Wider" });
    const [{ thread, entries: [first] }] = pinned.marks;
    expect(new TextDecoder().decode((await host.reviews.content!(ref, 1)).bytes)).toBe("<h1>Pier</h1>");
    const answer = async (from: typeof host, body: string, reply: string) => {
      const { id, message_id, entry } = await send(from, thread.id, body);
      return () => say("agent", human, encodeReply(id, "file_mark", reply, message_id, entry.address));
    };
    (await answer(host, "And lower", "Both done"))();
    const shown = async (from: typeof host) => (await from.reviews.open!(ref)).marks.flatMap(({ entries }) => entries.map(({ body }) => body));
    await vi.waitFor(async () => expect(await shown(host)).toEqual(["Wider", "And lower", "Both done"]), { timeout: 8000 });
    expect((await host.reviews.sendEntry!(ref, thread.id, { version: 1, entryId: first.id })).id).toBe(first.id);
    const late = await answer(host, "One more", "While you were away");
    host.stop();
    late();
    const again = start();
    await connected(again);
    await vi.waitFor(async () => expect((await shown(again)).at(-1)).toBe("While you were away"), { timeout: 8000 });
    expect((await again.comments.closeThread(thread.id)).state).toBe("closed");
    expect((await again.comments.reopenThread(thread.id)).state).toBe("open");
    await again.reviews.remove!(ref, thread.id);
    expect((await again.reviews.open!(ref)).marks).toEqual([]);
    expect([nexus.rows("review_marks").length, warned]).toEqual([1, []]);
  }, 30_000);

  it("takes in at its start what came while Lens was closed, and nothing twice", async () => {
    const { start, send, say, file, nexus, warned } = world();
    const before = start();
    await connected(before);
    const thread = await before.comments.openThread(comment(file));
    const { id, message_id, entry } = await send(before, thread.id, "Check the totals");
    before.stop();
    expect(before.visit()).toBeNull();
    say("agent", human, encodeReply(id, "file", "Done", message_id, entry.address));
    await expect(before.comments.append(thread.id, { kind: "note", body: "Too late" })).rejects.toThrow();
    for (let time = 0; time < 2; time++) {
      const host = start();
      await vi.waitFor(() => expect([warned, nexus.rows("comment_entries").map(({ body }) => body)]).toEqual([[], ["Check the totals", "Done"]]), { timeout: 8000 });
      host.stop();
    }
  }, 20_000);

  it("takes an answer from any agent out of the inbox, however many write, and asks the Gateway for nothing", async () => {
    const { start, send, say, file, reads, nexus, warned } = world();
    say("early", human, "Before any discussion");
    const host = start();
    await connected(host);
    const thread = await host.comments.openThread(comment(file));
    const { id, entry } = await send(host, thread.id, "Check the totals");
    for (let count = 0; count < 50; count++) say("agent-" + count, human, "Just chatting");
    say("bystander", human, encodeReply(id, "file", "I saw it too", undefined, entry.address));
    await vi.waitFor(() => expect(nexus.rows("comment_entries").at(-1)).toMatchObject({ body: "I saw it too", author_id: "bystander" }), { timeout: 8000 });
    expect(reads).toEqual([]);
    await vi.waitFor(() => expect(nexus.rows("incoming_messages")).toEqual([]), { timeout: 8000 });
    host.stop();
    say("latecomer", human, encodeReply(id, "file", "And while you were away", undefined, entry.address));
    const again = start();
    await connected(again);
    await vi.waitFor(() => expect(nexus.rows("comment_entries").at(-1)).toMatchObject({ author_id: "latecomer" }), { timeout: 8000 });
    expect([reads, warned]).toEqual([[], []]);
  }, 20_000);

  it("never lets the operator's token out, whatever fails", async () => {
    let failure: (() => Response | Promise<Response>) | undefined;
    const { start, file, warned } = world({ fails: () => failure?.() });
    const host = start();
    await connected(host);
    const thread = await host.comments.openThread(comment(file));
    const seen: unknown[] = [host.visit(), await host.comments.listThreads({ subject: { kind: "file", path: file } } as never), warned];
    const leak = "Bearer " + TOKEN;
    for (const next of [
      () => { throw new TypeError("fetch failed: " + leak, { cause: new Error(leak) }); },
      () => Response.json({ error: { code: "forbidden", message: "Refused " + leak, data: leak } }, { status: 403 }),
      () => Response.json({ error: leak }, { status: 500 }),
      () => new Response(leak, { status: 502 }),
    ]) {
      failure = next;
      for (const run of [() => host.comments.listEntries(thread.id), () => host.comments.append(thread.id, { kind: "note", body: "Look" })]) {
        const error = await run().then(() => { throw new Error("It should have failed"); }, (reason: Error) => reason);
        seen.push(error.message, error.stack, error.cause, { ...error });
      }
    }
    expect(inspect(seen, { depth: 8, showHidden: true })).not.toContain(TOKEN);
  }, 25_000);

  it("leaves nothing behind for what the Board tells, however often", async () => {
    const { start, outcomes } = world();
    let looked = 0;
    Object.defineProperty(outcomes, "rows", { get: () => { looked++; return []; } });
    const host = start();
    await connected(host);
    await new Promise(resolve => setTimeout(resolve, 100));
    let left = 0;
    const { addEventListener: add, removeEventListener: remove } = EventTarget.prototype;
    const count = (by: number) => function (this: EventTarget, ...args: Parameters<typeof add>) {
      if (this instanceof AbortSignal && args[0] === "abort") left += by;
      return (by > 0 ? add : remove).apply(this, args);
    };
    vi.spyOn(EventTarget.prototype, "addEventListener").mockImplementation(count(1) as typeof add);
    vi.spyOn(EventTarget.prototype, "removeEventListener").mockImplementation(count(-1) as typeof remove);
    const before = looked;
    try {
      for (let i = 0; i < 50; i++) {
        host.boardChanged("ticket");
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    } finally { vi.restoreAllMocks(); }
    expect(looked - before).toBeGreaterThanOrEqual(50);
    expect(left).toBeLessThanOrEqual(1);
  }, 20_000);

  it("begins another visit when Nexus was away, and the screens read again", async () => {
    let away = false;
    const { start, file } = world({ refuse: () => away });
    const host = start();
    await connected(host);
    const first = host.visit()!;
    const thread = await host.comments.openThread(comment(file));
    await host.comments.append(thread.id, { kind: "note", body: "Before" });
    away = true;
    await vi.waitFor(() => expect(host.visit()).toBeNull(), { timeout: 12_000 });
    away = false;
    await connected(host);
    expect(host.visit()!.id).not.toBe(first.id);
    await expect(first.store.read({ subject: "file", table: "comment_threads" })).rejects.toThrow();
    expect((await host.comments.listThreads({ subject: { kind: "file", path: file } } as never)).threads[0].thread.id).toBe(thread.id);
  }, 25_000);

  it("ends the visit when the Gateway moves, and never matches new messages against the old one", async () => {
    const { start, state, send, say, file, nexus } = world();
    const host = start();
    await connected(host);
    const first = host.visit()!;
    const thread = await host.comments.openThread(comment(file));
    const { id, message_id, entry } = await send(host, thread.id, "Check the totals");
    state.gateway = "http://127.0.0.1:47001";
    say("agent", human, encodeReply(id, "file", "From elsewhere", message_id, entry.address));
    await vi.waitFor(() => expect(host.visit()?.source).toBe(state.gateway), { timeout: 12_000 });
    expect(host.visit()!.id).not.toBe(first.id);
    await expect(first.store.read({ subject: "file", table: "comment_threads" })).rejects.toThrow();
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(nexus.rows("comment_entries").map(({ body }) => body)).toEqual(["Check the totals"]);
  }, 25_000);

  for (const [name, change] of [
    ["the logout", (state: { gateway: string | null }) => { state.gateway = null; }],
    ["another login at the same Gateway", (state: { token: string }) => { state.token = "another-made-up-token"; }],
    ["another Gateway", (state: { gateway: string | null }) => { state.gateway = "http://127.0.0.1:47001"; }],
  ] as const) {
    it("ends its right at once with " + name + ", also for a request under way", async () => {
      const { start, state, asked, tell, file, nexus } = world();
      const host = start();
      await connected(host);
      const first = host.visit()!;
      const thread = await host.comments.openThread(comment(file));
      await host.comments.append(thread.id, { kind: "note", body: "From before" });
      const watched = vi.fn();
      running.add(host.comments.subscribeSubject!({ kind: "file", path: file } as never, watched));
      watched.mockClear();
      let arrive = () => {};
      asked.slow = new Promise(resolve => { arrive = resolve; });
      const [reading, held] = [host.comments.listEntries(thread.id), first.store.read({ subject: "lens", table: "comment_entries", limit: 1 })]
        .map(asked => asked.then(() => "shown", (error: { kind?: string }) => error.kind));
      await vi.waitFor(() => expect(asked.signals.at(-1)!.aborted).toBe(false));
      const before = Date.now();
      change(state as never);
      tell();
      await vi.waitFor(() => expect(host.visit()).toBeNull(), { interval: 5 });
      expect(await Promise.all([reading, held])).toEqual(["conflict", "conflict"]);
      expect(Date.now() - before).toBeLessThan(1000);
      expect(asked.signals.at(-1)!.aborted).toBe(true);
      expect(watched).toHaveBeenCalled();
      arrive();
      asked.slow = null;
      const count = nexus.rows("comment_entries").length;
      await expect(first.store.read({ subject: "file", table: "comment_threads" })).rejects.toThrow();
      await expect(host.comments.append(thread.id, { kind: "note", body: "Too late" })).rejects.toThrow();
      expect(nexus.rows("comment_entries")).toHaveLength(count);
      // Whoever is let in afterwards begins anew.
      state.gateway ??= GATEWAY;
      await connected(host);
      expect(host.visit()!.id).toBeGreaterThan(first.id);
      expect((await bodies(host, thread.id)).map(([, , body]) => body)).toEqual(["From before"]);
    }, 15_000);
  }

  it("hands out no answer when the last look at the login fails after a logout", async () => {
    const { start, state, asked, tell, file } = world();
    const host = start();
    await connected(host);
    const first = host.visit()!;
    await host.comments.openThread(comment(file));
    const looks: (() => void)[] = [];
    state.look = () => new Promise((_, reject) => { looks.push(() => reject(new Error("Nobody answers: " + TOKEN))); });
    const requests = asked.signals.length;
    state.lookAfter = 1;
    const reading = first.store.read({ subject: "lens", table: "comment_entries", limit: 1 })
      .then(() => "shown", (error: Error & { kind?: string }) => [error.kind, error.message]);
    await vi.waitFor(() => expect([asked.signals.length, looks.length]).toEqual([requests + 1, 1]), { interval: 1 });
    state.look = null;
    state.gateway = null;
    tell();
    await vi.waitFor(() => expect(host.visit()).toBeNull(), { interval: 1 });
    looks[0]();
    expect(await reading).toEqual(["conflict", "Lens source changed"]);
  });

  it("holds an answer back in a short silence, keeps the right, and never sends a write again by itself", async () => {
    const { start, state, asked, nexus, file } = world();
    const host = start();
    await connected(host);
    const first = host.visit()!;
    const thread = await host.comments.openThread(comment(file));
    const before = nexus.rows("comment_entries").length;
    const batches = () => nexus.calls.filter(({ method }) => method === "batch").length;
    const sent = batches();
    // Silent from the moment that the write is taken.
    asked.taken = route => { if (route === "batch") state.silent = true; };
    const outcome = await host.comments.append(thread.id, { kind: "note", body: "Once" }).then(() => "saved", (error: Error & { kind?: string }) => error);
    expect(outcome).toMatchObject({ kind: "unavailable" });
    expect(String((outcome as Error).message)).not.toContain("Nobody answers");
    expect(batches()).toBe(sent + 1);
    expect(nexus.rows("comment_entries")).toHaveLength(before + 1);
    expect(host.visit()).toBe(first);
    asked.taken = null;
    state.silent = false;
    expect((await bodies(host, thread.id)).map(([, , body]) => body)).toEqual(["Once"]);
  });

  it("keeps the visit when Nexus only does not answer for a moment, and watches nothing after closing", async () => {
    const { start, state, tell, gatewayListeners } = world();
    const host = start();
    await connected(host);
    const first = host.visit();
    state.silent = true;
    tell();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(host.visit()).toBe(first);
    state.silent = false;
    host.stop();
    expect(gatewayListeners.size).toBe(0);
    expect(host.visit()).toBeNull();
  });

  it("moves the recipients after relinks in their order, and keeps what failed for the next start", async () => {
    let failing = false;
    const { start, nexus, relinks, relink, warned } = world({ fails: () => (failing ? Response.json({ error: { code: "internal_error" } }, { status: 500 }) : undefined) });
    const host = start();
    await connected(host);
    const thread = await host.comments.openThread({ kind: "task", v: 1, taskId: "ticket" } as never);
    await host.comments.addRecipient(thread.id, { project_id: "p", kind: "nexus-agent", source: GATEWAY, target_id: "agent" });
    const active = () => nexus.rows("comment_thread_recipients").filter(({ removed_at }) => removed_at === null).map(({ target_id }) => target_id);
    expect(active()).toEqual(["agent"]);
    relink("1", "agent", "second");
    relink("2", "second", "third");
    expect(await host.relinked()).toBe(true);
    expect([active(), relinks]).toEqual([["third"], []]);

    relink("3", "third", "fourth");
    relink("4", "fourth", "fifth");
    failing = true;
    expect(await host.relinked()).toBe(false);
    expect([active(), relinks.map(({ id }) => id)]).toEqual([["third"], ["3", "4"]]);
    expect(warned).toContain("threads.relink.pending");
    host.stop();
    expect(await host.relinked()).toBe(false);
    failing = false;
    start();
    await vi.waitFor(() => expect([active(), relinks]).toEqual([["fifth"], []]), { timeout: 8000 });
  }, 15_000);

  it("writes what was said before into a file for an agent without a command, anew each time, and takes it away with the discussion", async () => {
    const { start, send, file, folder, nexus, warned } = world();
    const discussions = path.join(folder, "lens", "discussions");
    const host = start("win32");
    await connected(host);
    const thread = await host.comments.openThread({ ...comment(file) as object, anchor: "Check the totals" } as never);
    await host.comments.append(thread.id, { kind: "note", body: "First\nover two lines" });
    expect(existsSync(discussions)).toBe(false);
    // More than one page of the store.
    for (let number = 2; number <= 203; number++) await host.comments.append(thread.id, { kind: "note", body: "Number " + number });
    const at = path.join(discussions, "TH-1.txt");
    // The message to the agent names the file, which has all of it.
    const { text: message } = await send(host, thread.id, "Now you");
    expect(message).toMatch(/\. More: .*TH-1\.txt$/);
    expect(message.endsWith(at)).toBe(true);
    const text = readFileSync(at, "utf8");
    expect(text).toMatch(/^Earlier messages in TH-1\nFile: .*notes\.md:3-3\nSection: Notes\nMarked text:\n {2}Check the totals\n\nUser, \d{4}-\d\d-\d\d \d\d:\d\d UTC \(TH-1:001\)\n {2}First\n {2}over two lines\n\n/);
    expect([text.includes("Number 203"), text.match(/^User, /gm)!.length]).toEqual([true, 204]);
    if (process.platform !== "win32") expect(statSync(at).mode & 0o777).toBe(0o600);
    // Without a place for the file the message still goes out.
    const nowhere = discussionHistory(path.join(file, "no-folder"), host.visit, event => warned.push(event));
    await nowhere.renew("TH-1");
    expect(warned).toEqual(["threads.history.file_failed"]);
    host.stop();

    writeFileSync(path.join(discussions, "TH-9.txt"), "Its discussion is gone");
    writeFileSync(path.join(discussions, ".new-left"), "half");
    writeFileSync(path.join(discussions, "mine.txt"), "not ours");
    await connected(start("win32"));
    await vi.waitFor(() => expect(readdirSync(discussions).sort()).toEqual(["TH-1.txt", "mine.txt"]));
    expect(nexus.rows("comment_entries")).toHaveLength(204);
  }, 20_000);

  it("finds a discussion that nobody has opened here, with its owner", async () => {
    const { start, file } = world();
    const other = start();
    await connected(other);
    await other.comments.openThread({ kind: "task", v: 1, taskId: "ticket" } as never);
    const thread = await other.comments.openThread(comment(file));
    await other.comments.append(thread.id, { kind: "note", body: "Look" });
    const host = start();
    await connected(host);
    const visit = host.visit()!;
    expect(visit.source).toBe(GATEWAY);
    expect(await visit.links("p")).toMatchObject([{ target_id: "agent" }]);
    expect(await visit.links(null)).toEqual([]);
    expect(await visit.resolve("T-1/TH-1")).toMatchObject({ kind: "task", key: "ticket", ref: "TH-1", subjectRef: "T-1", projectId: "p", closedReason: null });
    expect(await visit.lookup({ ref: "TH-2:001" })).toMatchObject({ thread: { id: thread.id }, entry: { address: "TH-2:001" }, owner: { path: file } });
    expect(await visit.lookup({ threadId: thread.id })).toMatchObject({ thread: { ref: "TH-2" }, entry: null });
    for (const wrong of ["TH-9", "T-2/TH-1"]) expect(await visit.resolve(wrong)).toBeNull();
    await expect(visit.lookup({ ref: "TH-9" })).rejects.toMatchObject({ kind: "not_found" });
  });

  it("is not available with a Nexus that does not know addresses, and names nothing in the log", async () => {
    let old = true;
    const { start, file, warned, folder } = world({ refuse: () => old });
    const host = start();
    await vi.waitFor(() => expect(warned).toEqual(["threads.host.unavailable"]));
    expect(host.visit()).toBeNull();
    await expect(host.comments.openThread(comment(file))).rejects.toThrow();
    await expect(host.comments.listThreads({ subject: { kind: "task", taskId: "ticket" } } as never)).rejects.toThrow();
    expect(host.tooOld()).toBe(true);
    // It is there as soon as Nexus is.
    old = false;
    await connected(host);
    expect(host.tooOld()).toBe(false);
    await host.comments.openThread(comment(file));
    expect(JSON.stringify(warned)).not.toMatch(new RegExp([TOKEN, folder, "address"].join("|")));
  }, 15_000);
});

it("correlates a route and receipt without logging names, text or source", async () => {
  const { start, send, traces } = world();
  const host = start();
  await connected(host);
  const thread = await host.comments.openThread({ kind: "task", v: 1, taskId: "ticket" } as never);
  await send(host, thread.id, "Private text");
  const trace_id = (traces[0] as { trace_id: string }).trace_id;
  expect(trace_id).toMatch(/^[0-9a-f]{32}$/);
  expect(traces).toEqual(["route", "receipt"].map((event, index) => ({
    trace_id, component: "lens.threads", event: "threads." + event, summary: "threads." + event,
    outcome: index === 0 ? "addressed" : "accepted_by_bus",
  })));
});

it("records the decision once in each open discussion and leaves follow-ups open after a lost acknowledgement", async () => {
  const { start, nexus, outcomes } = world();
  const host = start();
  await connected(host);
  await host.outcomes();
  const subject = JSON.stringify(["lens.action-board", "decision", 1, "d"]);
  const store = host.visit()!.store;
  await store.batch({ subject, expectedRevision: 0, mutationId: crypto.randomUUID(), operations: [
    { op: "insert", table: "comment_threads", rows: ["a", "b", "closed", "later"].map((id, index) => ({
      id, ref_number: index + 1, subject_kind: "decision", subject_key: "d", project_id: "p",
      subject_version: 1, subject_json: JSON.stringify({ kind: "decision", v: 1, decisionId: "d" }),
      state: id === "closed" ? "closed" : "open", closed_at: id === "closed" ? 2 : null, created_at: id === "later" ? Date.now() / 1000 + 3600 : 1 })) },
  ] });
  nexus.storeEntry("a", { body: "What now?" });
  outcomes.rows.push({ id: "a".repeat(32), kind: "decision", key: "d", state: "decided", ref: "D-9", projectId: "p", at: Date.now() / 1000, body: "Decided D-9: Yes" });
  outcomes.lose = true;
  expect(await host.outcomes()).toBe(false);
  expect(nexus.rows("comment_threads").map(row => row.state)).toEqual(["closed", "closed", "closed", "open"]);
  expect(nexus.rows("comment_entries")).toMatchObject([{ body: "What now?" },
    { thread_id: "a", number: 2, address: "TH-1:002", kind: "system", body: "Decided D-9: Yes" },
    { thread_id: "b", number: 1, address: "TH-2:001", kind: "system" }]);
  await store.batch({ subject, expectedRevision: 3, mutationId: crypto.randomUUID(), operations: [
    { op: "update", table: "comment_threads", filter: [{ col: "id", op: "eq", value: "a" }], set: { state: "open", closed_at: null } },
  ] });
  outcomes.lose = false;
  expect(await host.outcomes()).toBe(true);
  expect(outcomes.rows).toEqual([]);
  expect(nexus.rows("comment_entries")).toHaveLength(3);
  expect(nexus.rows("comment_threads")[0].state).toBe("open");
});

it("keeps the discussions of a finished ticket closed after it is reopened, but not a new one", async () => {
  const { start, state, outcomes, nexus } = world();
  const host = start();
  await connected(host);
  const subject = { kind: "task", v: 1, taskId: "ticket" } as never;
  const former = await host.comments.openThread(subject);
  await host.comments.append(former.id, { kind: "note", body: "Before" });
  // Done and reopened before the host had a chance to close anything.
  outcomes.rows.push({ id: "b".repeat(32), kind: "task", key: "ticket", state: "done", ref: "T-1", projectId: "p", at: Date.now() / 1000 });
  await new Promise(resolve => setTimeout(resolve, 5));
  const later = await host.comments.openThread(subject);
  outcomes.lose = true;
  expect(await host.outcomes()).toBe(false);
  outcomes.lose = false;
  expect(await host.outcomes()).toBe(true);
  expect([outcomes.rows, state.board]).toEqual([[], "todo"]);
  expect(nexus.rows("comment_threads").map(row => row.state)).toEqual(["closed", "open"]);
  await expect(host.comments.append(former.id, { kind: "note", body: "After" })).rejects.toThrow("ticket done");
  await expect(host.comments.reopenThread(former.id)).rejects.toThrow("start a new discussion");
  expect((await host.comments.append(later.id, { kind: "note", body: "After" })).body).toBe("After");
});

it("takes a former answer from Windows as it was piped, once, and says which ones found no place", async () => {
  const { start, send, say, nexus, placements } = world();
  const host = start("win32");
  await connected(host);
  const thread = await host.comments.openThread({ kind: "task", v: 1, taskId: "ticket" } as never);
  const first = await send(host, thread.id, "One");
  const { id, entry } = await send(host, thread.id, "Two");
  host.stop();
  const header = (more: object = {}) => JSON.stringify({ type: "message-thread", source: "action-board",
    payload: { id, type: "task", address: entry.address, threadId: thread.id, entryId: entry.id, ...more } });
  const text = "Réponse ü 🪴\r\n日本 'literal' \"quotes\" $HOME `n";
  const wrongId = say("agent", human, header({ entryId: first.entry.id }) + "\nwrong");
  const otherId = say("agent", human, header({ threadId: "other" }) + "\nother");
  // PowerShell puts a mark before what it pipes, and a line ending after it.
  const messageId = say("agent", human, "\ufeff" + header() + "\r\n" + text + "\r\n");
  for (let i = 0; i < 2; i++) {
    placements.mockClear();
    const reopened = start("win32");
    await vi.waitFor(() => expect(placements).toHaveBeenCalledWith({ messageId: otherId, discussion: id, reason: "discussion_unavailable" }));
    if (!i) await vi.waitFor(() => expect(placements).toHaveBeenCalledWith({ messageId, discussion: id, reason: null }));
    expect(placements).toHaveBeenCalledWith({ messageId: wrongId, discussion: id, reason: "receipt_unmatched" });
    expect(await reopened.comments.unplacedAnswers!()).toMatchObject({ [wrongId]: "receipt_unmatched" });
    reopened.stop();
  }
  expect(nexus.rows("comment_entries").slice(2)).toMatchObject([
    { thread_id: thread.id, address: "TH-1:002:001", author_id: "agent", body: text, relay_message_id: messageId },
  ]);
});

it("keeps an answer that found no comment in the inbox for 30 days, and not longer", async () => {
  const { start, nexus } = world();
  const store = nexus.client("human:operator");
  const body = encodeReply("T-1/TH-9", "task", "Nobody asked", undefined, "TH-9:001");
  for (const [messageId, days] of [["old", 31], ["new", 1]] as const) await keepIncoming(store, { messageId, from: "agent", to: human, body, at: Date.now() - days * 86_400_000 });
  await connected(start());
  await vi.waitFor(() => expect(nexus.rows("incoming_messages").map(row => row.message_id)).toEqual(["new"]), { timeout: 8000 });
});

it("never substitutes the supplied author or a new owner on Windows", async () => {
  const { start, state, nexus } = world();
  const host = start("win32");
  await connected(host);
  const thread = await host.comments.openThread({ kind: "task", v: 1, taskId: "ticket" } as never);
  const input = { kind: "ask" as const, body: "Question", author: { id: "operator", label: "Me" } };
  state.authorId = "";
  await expect(host.comments.append(thread.id, input)).rejects.toThrow("Nexus could not identify");
  expect(nexus.rows("comment_entries")).toHaveLength(0);
  state.authorId = human;
  const entry = await host.comments.append(thread.id, input);
  expect(entry.author.id).toBe(human);
  state.authorId = "h_" + "b".repeat(32);
  await expect(host.comments.address(entry.id, [{ agent_id: "agent", label: "A",
    recipient: { project_id: "", kind: "direct-agent:lens.nexus", source: GATEWAY, target_id: JSON.stringify(["agent", null]) } }]))
    .rejects.toThrow("does not match");
  expect(nexus.rows("comment_delivery_batches")).toHaveLength(0);
});

it("returns the same Windows first comment after a restart, only for its original author", async () => {
  const { start, state, nexus } = world();
  const first = start("win32");
  await connected(first);
  const subject = { kind: "task", v: 1, taskId: "ticket" } as const;
  const request = { body: "First", requestId: crypto.randomUUID() };
  const saved = await first.comments.openWithEntry!(subject, {}, request);
  expect(saved.entry.author.id).toBe(human);
  first.stop();
  nexus.restart();
  const next = start("win32");
  await connected(next);
  const retry = await next.comments.openWithEntry!(subject, {}, request);
  expect(retry.thread.id).toBe(saved.thread.id);
  expect(retry.entry.id).toBe(saved.entry.id);
  state.authorId = "h_" + "f".repeat(32);
  await expect(next.comments.openWithEntry!(subject, {}, request)).rejects.toThrow();
  expect(nexus.rows("comment_threads")).toHaveLength(1);
  expect(nexus.rows("comment_entries")).toHaveLength(1);
});

it("reconnects a quiet visit on a new boot with unchanged URL and operator token", async () => {
  const { state, start, tell } = world();
  const host = start();
  await connected(host);
  const first = host.visit()!;
  state.daemonBootId = "second";
  tell();
  await vi.waitFor(() => expect(host.visit()?.id ?? first.id).not.toBe(first.id), { timeout: 6000 });
});

it("waits for a change or a use when the plugin is missing, even at tables", async () => {
  const { start, tell } = world();
  let missing = true;
  const storage = vi.fn<typeof gatewayFixture>(async access => {
    if (missing) throw new LensStoreError("plugin_required", "missing");
    return gatewayFixture(access);
  });
  const host = start("linux", { storage });
  await vi.waitFor(() => expect(host.pluginRequired()).toBe(true));
  await new Promise(resolve => setTimeout(resolve, 2200));
  expect(storage).toHaveBeenCalledTimes(1);
  host.retryPlugin();
  await vi.waitFor(() => expect(storage).toHaveBeenCalledTimes(2));
  missing = false;
  tell();
  await connected(host);
  expect(host.pluginRequired()).toBe(false);
}, 8000);

it("binds first comments and retries to the current phone owner and the desktop to the person there", async () => {
  const { start, state, nexus } = world();
  const host = start();
  await connected(host);
  const subject = { kind: "task", v: 1, taskId: "ticket" } as const;
  const request = { body: "First", requestId: crypto.randomUUID() };
  const open = () => host.asPhoneOwner(human, () => host.comments.openWithEntry!(subject, {}, request));
  const saved = await open();
  expect(saved.entry.author.id).toBe(human);
  expect((await open()).entry.id).toBe(saved.entry.id);
  const input = { kind: "note" as const, requestId: crypto.randomUUID(), body: "Reply", author: { id: "fake", label: "Fake" } };
  const append = () => host.asPhoneOwner(human, () => host.comments.append(saved.thread.id, input));
  const reply = await append();
  expect(reply.author.id).toBe(human);
  expect((await append()).id).toBe(reply.id);
  expect((await host.comments.append(saved.thread.id, { kind: "note", body: "Desktop" })).author.id).toBe(human);
  state.authorId = "h_" + "f".repeat(32);
  await expect(append()).rejects.toMatchObject({ kind: "conflict" });
  expect(nexus.rows("comment_entries")).toHaveLength(3);
});

it("rechecks a file by ID before the first refresh after a new boot", async () => {
  const { start, state, file, tell } = world();
  const host = start();
  await connected(host);
  const first = host.visit()!.id;
  const thread = await host.comments.openThread(comment(file));
  await host.comments.append(thread.id, { kind: "note", body: "Remember" });
  state.daemonBootId = "new-boot";
  tell();
  await vi.waitFor(() => expect(host.visit()?.id ?? first).not.toBe(first), { timeout: 6000 });
  expect((await host.comments.listEntries(thread.id)).entries.map(e => e.body)).toEqual(["Remember"]);
}, 9000);

it("keeps discussions live on bridge://local without a Gateway token and reconnects when a Gateway appears", async () => {
  const { start, state, nexus, file, tell, reads } = world();
  state.gateway = "bridge://local";
  state.token = null;
  // Mirror localDiscussionsHost in main.ts, whose pluginStore uses daemon IPC rather than right.ask.
  const direct = nexus.client("human:operator");
  const localStorage = async () => ({
    read: (req: Parameters<typeof direct.read>[0]) => direct.read(req),
    batch: (req: Parameters<typeof direct.batch>[0]) => direct.batch(req),
    receipt: (key: string) => direct.receipt(key),
    changes: (_req: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
      const stop = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
    }),
  });
  const host = start("linux", { storage: localStorage as unknown as typeof gatewayFixture });
  await connected(host);
  const first = host.visit()!;
  expect(first.source).toBe("bridge://local");
  const thread = await host.comments.openThread(comment(file));
  await host.comments.append(thread.id, { kind: "note", body: "Local bridge comment" });
  expect((await host.comments.listEntries(thread.id)).entries.map(e => e.body)).toEqual(["Local bridge comment"]);
  expect(reads).toEqual([]);

  // Local recipient delivers over daemon IPC messages, and remote recipient stays unreached without a Gateway HTTP token.
  const entry = await host.comments.append(thread.id, { kind: "ask", body: "Bridge ping" });
  const { recipients: [localRes, remoteRes] } = await host.comments.deliver!(entry.id, {
    recipients: [
      {
        agent_id: "local_agent",
        label: "Local Agent",
        recipient: {
          project_id: "",
          kind: "direct-agent:lens.nexus",
          source: "bridge://local",
          target_id: JSON.stringify(["local_agent", null]),
        },
      },
      {
        agent_id: "remote_agent",
        label: "Remote Agent",
        recipient: {
          project_id: "",
          kind: "direct-agent:lens.nexus",
          source: "bridge://local",
          target_id: JSON.stringify(["remote_agent", "peer-node"]),
        },
      },
    ],
  });
  expect(localRes?.state).toBe("sent");
  expect(remoteRes?.state).toBe("unknown");
  expect(reads).toEqual([]);

  state.localGateway = GATEWAY;
  tell();
  await vi.waitFor(() => expect(host.visit()?.localGateway).toBe(GATEWAY), { timeout: 6000 });
  expect(host.visit()?.source).toBe("bridge://local");
  const aliased = await host.comments.append(thread.id, { kind: "ask", body: "Existing recipient" });
  const sent = await host.comments.deliver!(aliased.id, {
    recipients: [{ agent_id: "local_agent", label: "Local Agent",
      recipient: { project_id: "", kind: "direct-agent:lens.nexus", source: GATEWAY,
        target_id: JSON.stringify(["local_agent", null]) } }],
  });
  expect(sent.recipients[0]?.state).toBe("sent");
  expect(reads).toEqual([]);
  state.localGateway = undefined;
  state.gateway = GATEWAY;
  state.token = TOKEN;
  tell();
  await vi.waitFor(() => expect(host.visit()?.source).toBe(GATEWAY), { timeout: 6000 });
  expect(host.visit()?.id).not.toBe(first.id);
  const followup = await host.comments.append(thread.id, { kind: "ask", body: "After reconnect" });
  const { recipients } = await host.comments.deliver!(followup.id, {
    recipients: ["bridge://local", "http://127.0.0.1:14100"].map((source, i) => ({
      agent_id: "worker_" + i, label: "Worker " + i,
      recipient: { project_id: "", kind: "direct-agent:lens.nexus", source,
        target_id: JSON.stringify(["worker_" + i, null]) },
    })),
  });
  expect(recipients.map(r => r.state)).toEqual(["sent", "refused"]);
}, 9000);
