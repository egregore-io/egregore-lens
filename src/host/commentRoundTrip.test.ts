// @vitest-environment node
// A comment on its way to an agent and back, over a whole local Nexus. Python stands still in all of it.
import { howToAnswer } from "@/threads/commentMessage";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeDesks, desk, IGOR, KATE } from "./__tests__/desk";
import { PERSON } from "./__tests__/localNexus";
import { threadCli } from "./threadCli";

afterEach(closeDesks);
const first = (body: string, ...recipients: object[]) => ({ requestId: crypto.randomUUID(), body, deliver: { recipients } }) as never;
const soon = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 8000, interval: 20 });

async function ready(options: Parameters<typeof desk>[0] = {}) {
  const all = await desk(options);
  const host = all.start();
  await all.connected(host);
  await soon(() => { if (!all.python.calls.includes("projects.get_project")) throw new Error("Not asked yet"); });
  all.python.stopped = true;
  const states = () => all.nexus.rows("comment_entry_receipts").map(row => row.state);
  return { ...all, host, states };
}

describe.each([["a Nexus that says what a reply answers", { tellsAnswers: true }], ["one that does not", { tellsAnswers: false }]])("over %s", (_name, options) => {
  const old = !options.tellsAnswers;
  /** The agent's normal reply. Where Nexus does not say what it answers, it begins as the message asks. */
  const answer = (all: Awaited<ReturnType<typeof ready>>, agent: string, body: string) => {
    const message = all.nexus.messages.filter(row => row.toAgentId === agent).at(-1)!;
    const begin = /that begins with ([^\s)]+)/.exec(message.body)?.[1];
    return all.nexus.reply(agent, (old ? begin + " " : "") + body, message.messageId);
  };

  it("takes a comment on a file, a page, a mock-up and a ticket to an agent and its normal reply back under it, with Python standing still", async () => {
    const all = await ready(options);
    const { host, nexus, work, onFile, onTicket, to, said, states } = all;
    writeFileSync(join(work, "page.md"), "# Plan\n\nPage\n");
    const page = { ...onFile() as object, path: join(work, "page.md"), startLine: 3, endLine: 3, anchor: "Page" } as never;
    for (const [index, subject] of [onFile(3), page, onTicket()].entries()) {
      const { thread } = await host.comments.openWithEntry!(subject, {}, first("Do they add up?", to(IGOR)));
      await soon(() => expect(states()).toHaveLength(index + 1));
      answer(all, IGOR, "They do.\nAll of them.");
      await soon(async () => expect(await said(host, thread.id)).toEqual([[thread.ref + ":001", "User", "Do they add up?"], [thread.ref + ":001:001", "Igor", "They do.\nAll of them."]]));
    }
    const mockup = join(work, "pier.html");
    writeFileSync(mockup, "<h1>Pier</h1>");
    const { file_id: fileId, project_id: projectId } = await host.reviews.open!({ path: mockup });
    const { marks: [{ thread, entries: [note] }] } = await host.reviews.note!({ fileId, projectId }, { version: 1, page: 1, rect: [0.1, 0.1, 0.2, 0.2], quote: "Book now", body: "Wider" });
    expect((await host.comments.deliver!((await host.reviews.sendEntry!({ fileId, projectId }, thread.id, { version: 1, entryId: note.id })).id, { recipients: [to(IGOR)] })).recipients)
      .toMatchObject([{ state: "sent" }]);
    // Each kind of place says itself where it is.
    expect(nexus.messages.filter(({ toAgentId }) => toAgentId === IGOR).map(({ body }) => body.split("\n")[0])).toEqual([
      `Owner, on ${all.file}:3 (TH-1):`, `Owner, on ${join(work, "page.md")}:3 (TH-2):`, `Owner, on T-1 "Paint the pier", To do (TH-3):`, `Owner, on ${mockup}, "Book now" (TH-4):`]);
    expect(nexus.messages.at(-1)!.body).toMatch(/\nAnswer with: lens thread reply TH-4:001 [^\n]*\. More: lens thread history TH-4$/);
    answer(all, IGOR, "Done");
    await soon(async () => expect((await said(host, thread.id)).at(-1)).toEqual([thread.ref + ":001:001", "Igor", "Done"]));
    expect(states()).toEqual(Array(4).fill("accepted_by_bus"));
    expect(nexus.messages).toHaveLength(8);
  }, 40_000);

  it("takes in at the next start what came while Lens was closed, once each", async () => {
    const all = await ready(options);
    const { host, start, connected, python, onTicket, to, said, states } = all;
    const { thread } = await host.comments.openWithEntry!(onTicket(), {}, first("One", to(IGOR), to(KATE)));
    await soon(() => expect(states()).toHaveLength(2));
    await soon(() => expect(all.nexus.rows("ref_counters").map(row => row.name)).toContainEqual(expect.stringMatching(/^answers_/)));
    host.stop();
    answer(all, IGOR, "While you were away");
    answer(all, KATE, "Me too");
    python.stopped = false;
    for (let time = 0; time < 2; time++) {
      const again = start();
      await connected(again);
      await soon(async () => expect((await said(again, thread.id)).map(([, who, body]) => [who, body]))
        .toEqual([["User", "One"], ["Igor", "While you were away"], ["Kate", "Me too"]]));
      await new Promise(resolve => setTimeout(resolve, 400));
      again.stop();
    }
    expect(all.nexus.rows("comment_entries")).toHaveLength(3);
  }, 40_000);
});

it("says nothing of itself to an agent but who, where and what, with the one line that says how to answer", async () => {
  const all = await ready();
  const { host, nexus, onFile, file, to, states } = all;
  await host.comments.openWithEntry!(onFile(3), {}, first("Do they add up?", to(IGOR)));
  await soon(() => expect(states()).toHaveLength(1));
  expect(nexus.messages[0]!.body).toBe(`Owner, on ${file}:3 (TH-1):\n"Do they add up?"\n${howToAnswer("TH-1:001")}. More: lens thread history TH-1`);
  nexus.reply(IGOR, "Yes", nexus.messages[0]!.messageId);
  await soon(() => expect(nexus.rows("comment_entries")).toHaveLength(2));
  await host.comments.openWithEntry!(onFile(4), {}, first("And these?", to(IGOR)));
  await soon(() => expect(states()).toHaveLength(2));
  expect(nexus.messages.at(-1)!.body).toBe(`Owner, on ${file}:4 (TH-2):\n"And these?"\n${howToAnswer("TH-2:001")}. More: lens thread history TH-2`);
}, 30_000);

it("tells an agent the title and the link of what a plugin shows, and takes its answer by message and by command", async () => {
  const all = await ready();
  const { host, nexus, to, said, states } = all;
  const element = { kind: "element", v: 1, owner: "acme.boards", elementId: "one:sketch:a/b", projectId: "p", title: "Queue messages safely",
    link: "lens://project/p/sketch/a/b" } as const;
  const { thread } = await host.comments.openWithEntry!(element, {}, first("Not before the tests pass", to(IGOR)));
  await soon(() => expect(states()).toEqual(["accepted_by_bus"]));
  expect(nexus.messages[0]!.body).toBe('Owner, on "Queue messages safely", lens://project/p/sketch/a/b (TH-1):\n'
    + `"Not before the tests pass"\n${howToAnswer("TH-1:001")}. More: lens thread history TH-1`);
  nexus.reply(IGOR, "They pass now", nexus.messages[0]!.messageId);
  await soon(() => expect(nexus.rows("comment_entries")).toHaveLength(2));
  const cli = threadCli(host.visit()!);
  expect(await cli.answer({ method: "comments.agent_reply", agentId: IGOR, args: { ref: "TH-1:001", body: "By command" } })).toMatchObject({ ok: true });
  expect((await said(host, thread.id)).map(([, , body]) => body)).toEqual(["Not before the tests pass", "They pass now", "By command"]);
  // Who looks it up gets the title and the link as well, and no file that is not there.
  const shown = await cli.answer({ method: "comments.thread_resolve", agentId: null, args: { ref: "TH-1" } });
  expect(shown).toMatchObject({ ok: true, result: { thread: { ref: "TH-1", subject: { title: element.title, link: element.link } }, entry: null } });
  expect(shown.ok && "location" in (shown.result as object)).toBe(false);
}, 30_000);

it("files once what was answered before the plugin kept messages, and leaves nothing behind in the inbox", async () => {
  const all = await ready({ keeps: false });
  const { host, nexus, python, start, connected, onTicket, to, said, states } = all;
  const { thread } = await host.comments.openWithEntry!(onTicket(), {}, first("One", to(IGOR), to(KATE)));
  await soon(() => expect(states()).toHaveLength(2));
  nexus.reply(IGOR, "TH-1:001 From before");
  nexus.reply(IGOR, "Good morning");
  await soon(() => expect(all.warned).toEqual(["threads.reply.no_inbox"]));
  host.stop();
  nexus.state.keeps = true;
  python.stopped = false;
  nexus.restart();
  const again = start();
  await connected(again);
  await soon(async () => expect((await said(again, thread.id)).map(([, who, body]) => [who, body])).toEqual([["User", "One"], ["Igor", "From before"]]));
  nexus.reply(KATE, "TH-1:001 And now");
  nexus.reply(KATE, "Only for the chat");
  await soon(async () => expect((await said(again, thread.id)).at(-1)).toEqual(["TH-1:001:002", "Kate", "And now"]));
  await soon(() => expect(nexus.rows("incoming_messages")).toEqual([]));
  expect(nexus.rows("comment_entries")).toHaveLength(3);
}, 40_000);

it("still takes the former reply command, and never files a chat under a comment", async () => {
  const { host, nexus, onTicket, to, said, states } = await ready();
  const { thread } = await host.comments.openWithEntry!(onTicket(), {}, first("One", to(IGOR)));
  await soon(() => expect(states()).toHaveLength(1));
  nexus.reply(IGOR, "Good morning");
  nexus.reply(KATE, "TH-1:001 is not mine");
  expect(await threadCli(host.visit()!).answer({ method: "comments.agent_reply", agentId: IGOR, args: { ref: "T-1/TH-1:001", body: "By command" } })).toMatchObject({ ok: true });
  await new Promise(resolve => setTimeout(resolve, 500));
  expect((await said(host, thread.id)).map(([, , body]) => body)).toEqual(["One", "By command"]);
}, 30_000);

it("goes out once under one number when Nexus takes it and its answer is lost, also when Send is pressed meanwhile", async () => {
  const { host, nexus, onTicket, to, states } = await ready();
  nexus.state.silent = true;
  const { entry } = await host.comments.openWithEntry!(onTicket(), {}, first("One", to(IGOR)));
  await soon(() => expect(nexus.messages).toHaveLength(1));
  const pressed = Promise.all([1, 2].map(() => host.comments.deliver!(entry.id, { recipients: [to(IGOR)] })));
  await soon(() => expect(states()).toEqual(["accepted_by_bus"]));
  nexus.state.silent = false;
  expect((await pressed).map(({ recipients: [one] }) => one!.state)).toEqual(["sent", "sent"]);
  expect((await host.comments.deliver!(entry.id, { recipients: [to(IGOR)] })).recipients[0]!.state).toBe("sent");
  expect(nexus.messages).toHaveLength(1);
}, 30_000);

it("notes that Nexus took each of 25 comments, whatever else changes in the discussions at that moment", async () => {
  const { host, nexus, onFile, to, states } = await ready();
  nexus.state.holdMs = 30;
  await Promise.all(Array.from({ length: 25 }, async (_, at) => {
    const { thread } = await host.comments.openWithEntry!(onFile(at + 1), {}, first("Number " + at, to(IGOR)));
    await host.comments.append(thread.id, { kind: "note", body: "Meanwhile" });
  }));
  await soon(() => expect(states()).toEqual(Array(25).fill("accepted_by_bus")));
  expect(new Set(nexus.messages.map(row => row.body)).size).toBe(25);
  expect(nexus.messages).toHaveLength(25);
}, 40_000);

it("retries a saved local recipient once after cold startup without Gateway discovery", async () => {
  const { start, connected, nexus, onTicket, onFile, to } = await desk();
  const local = to(IGOR);
  const peer = to(KATE);
  peer.recipient.target_id = JSON.stringify([KATE, "peer"]);
  unlinkSync(join(nexus.home, "gateway.json"));
  const host = start();
  await connected(host);
  const thread = await host.comments.openThread(onTicket());
  const entry = await host.comments.append(thread.id, { kind: "ask", body: "Review" });
  const retry = () => host.comments.deliver!(entry.id, { recipients: [local] });
  nexus.state.rosterNode = "other";
  expect((await retry()).recipients[0]?.state).toBe("unknown");
  nexus.state.rosterNode = "local";
  nexus.state.liveBoot = "different-stream";
  expect((await retry()).recipients[0]?.state).toBe("unknown");
  nexus.state.liveBoot = null;
  expect(nexus.messages).toHaveLength(0);
  nexus.agents.delete(IGOR);
  expect((await retry()).recipients[0]?.state).toBe("refused");
  nexus.agents.set(IGOR, local.label);
  expect((await retry()).recipients[0]?.state).toBe("sent");
  expect((await retry()).recipients[0]?.state).toBe("sent");
  const file = await host.comments.openThread(onFile());
  const note = await host.comments.append(file.id, { kind: "ask", body: "Check" });
  expect((await host.comments.deliver!(note.id, { recipients: [local, peer] })).recipients.map(r => r.state))
    .toEqual(["sent", "refused"]);
  expect(nexus.messages.map(m => m.toAgentId)).toEqual([IGOR, IGOR]);
  expect(nexus.http).toHaveLength(0);
}, 30_000);

it("says that it was not sent only when Nexus refused it, and sends it then under the same number", async () => {
  const { host, nexus, onTicket, to, states } = await ready();
  nexus.state.refuse = "The agent is archived";
  const { entry } = await host.comments.openWithEntry!(onTicket(), {}, first("One", to(IGOR)));
  await soon(() => expect(states()).toEqual(["failed"]));
  expect((await host.comments.deliver!(entry.id, { recipients: [to(IGOR)] })).recipients).toMatchObject([{ state: "refused", detail: "The agent is archived" }]);
  const [batch] = nexus.rows("comment_delivery_batches");
  nexus.state.refuse = null;
  expect((await host.comments.deliver!(entry.id, { recipients: [to(IGOR)] })).recipients).toMatchObject([{ state: "sent" }]);
  expect(nexus.rows("comment_delivery_batches")).toMatchObject([{ id: batch!.id, idempotency_key: batch!.idempotency_key, state: "accepted_by_bus" }]);
  expect(nexus.messages).toHaveLength(1);
}, 30_000);

it("sends at the next start what was kept and not sent, and finds what had gone out, also when Nexus has forgotten the request", async () => {
  const { host, nexus, python, start, connected, onTicket, to, states } = await ready();
  nexus.state.up = false;
  const { entry } = await host.comments.openWithEntry!(onTicket(), {}, first("Never left", to(IGOR)));
  const { entry: other } = await host.comments.openWithEntry!(onTicket(), {}, first("Left", to(KATE)));
  host.stop();
  expect(states()).toEqual([]);
  nexus.state.up = true;
  // The second one had reached Nexus, and Lens was gone before it could note that.
  const sent = nexus.rows("comment_delivery_batches").find(row => row.recipient_label === "Kate")!;
  nexus.take({ fromName: "Owner", fromAgentId: PERSON, toName: "Kate", toAgentId: KATE, body: String(sent.message_body), metadataJson: JSON.stringify({ commentDelivery: sent.idempotency_key }) });
  nexus.restart(true);
  python.stopped = false;
  const again = start();
  await connected(again);
  await soon(() => expect(states()).toEqual(["accepted_by_bus", "accepted_by_bus"]));
  expect(nexus.messages.map(row => row.toAgentId).sort()).toEqual([IGOR, KATE].sort());
  for (const [id, agent] of [[entry.id, IGOR], [other.id, KATE]] as const) {
    expect((await again.comments.deliver!(id, { recipients: [to(agent)] })).recipients[0]!.state).toBe("sent");
  }
  expect(nexus.messages).toHaveLength(2);
}, 40_000);

describe("comments that go out with one press", () => {
  async function several(options?: Parameters<typeof desk>[0]) {
    const all = await ready(options);
    const { host, onTicket, to } = all;
    const { thread, entry } = await host.comments.openWithEntry!(onTicket(), {}, { requestId: crypto.randomUUID(), body: "One" } as never);
    const later = [];
    for (const body of ["Two", "Three"]) later.push(await host.comments.append(thread.id, { kind: "note", body }));
    const entries = [entry, ...later];
    const press = (from = host, to_ = [IGOR]) => from.comments.deliverTogether!(entries.map(({ id }) => ({ entry_id: id, recipients: to_.map((agent) => to(agent)) })));
    return { ...all, thread, entries, press };
  }

  it("are one message to each agent, noted on every comment, and each can be answered", async () => {
    const { host, nexus, thread, press, states, said } = await several();
    expect((await press(host, [IGOR, KATE])).map(({ recipients }) => recipients.map(({ state }) => state))).toEqual(Array(3).fill(["sent", "sent"]));
    expect(nexus.messages.map(({ toAgentId }) => toAgentId).sort()).toEqual([IGOR, KATE].sort());
    const [{ body, messageId }] = nexus.messages.filter(({ toAgentId }) => toAgentId === IGOR);
    expect(body.split("\n")[0]).toBe('Owner, 3 comments on T-1 "Paint the pier", To do (TH-1):');
    for (const [at, words] of ["One", "Two", "Three"].entries()) expect(body).toContain(`"${words}"\n${howToAnswer(`TH-1:00${at + 1}`)}`);
    expect(states()).toEqual(Array(6).fill("accepted_by_bus"));
    // Pressed again, nothing goes out twice.
    await press(host, [IGOR, KATE]);
    expect(nexus.messages).toHaveLength(2);
    nexus.reply(IGOR, "TH-1:002 Done", messageId);
    await soon(async () => expect((await said(host, thread.id)).map(([address, , words]) => [address, words])).toContainEqual(["TH-1:002:001", "Done"]));
  }, 30_000);

  it("stay when Nexus refuses the message, and go out with what was written since", async () => {
    const { host, nexus, thread, entries, press, to, states } = await several();
    nexus.state.refuse = "The agent is archived";
    expect((await press()).map(({ recipients: [one] }) => one!.state)).toEqual(Array(3).fill("refused"));
    nexus.state.refuse = null;
    entries.push(await host.comments.append(thread.id, { kind: "note", body: "Four" }));
    expect((await host.comments.deliverTogether!(entries.map(({ id }) => ({ entry_id: id, recipients: [to(IGOR)] })))).map(({ recipients: [one] }) => one!.state)).toEqual(Array(4).fill("sent"));
    expect(nexus.messages.map(({ body }) => body.split("\n")[0])).toEqual(['Owner, 4 comments on T-1 "Paint the pier", To do (TH-1):']);
    expect(states().filter((state) => state === "accepted_by_bus")).toHaveLength(4);
  }, 30_000);

  it("are found as one message by the next start of Lens, which sends nothing twice", async () => {
    const { host, nexus, python, start, connected, press, states } = await several();
    nexus.state.up = false;
    void press().catch(() => {});
    await soon(() => expect(nexus.rows("comment_dispatch_claims")).toHaveLength(3));
    host.stop();
    nexus.state.up = true;
    const [first] = nexus.rows("comment_delivery_batches");
    nexus.take({ fromName: "Owner", fromAgentId: PERSON, toName: "Igor", toAgentId: IGOR, body: String(first!.message_body),
      metadataJson: JSON.stringify({ commentDelivery: String(first!.idempotency_key).replace(/\+\d+$/, "") }) });
    python.stopped = false;
    const again = start();
    await connected(again);
    await soon(() => expect(states()).toEqual(Array(3).fill("accepted_by_bus")));
    expect(nexus.messages).toHaveLength(1);
  }, 40_000);
});

it("does not send what was kept for a ticket that was finished before it could go out", async () => {
  const { host, nexus, python, start, connected, onTicket, to, states } = await ready();
  nexus.state.up = false;
  await host.comments.openWithEntry!(onTicket(), {}, first("Too late", to(IGOR)));
  host.stop();
  nexus.state.up = true;
  python.tickets[0] = { ...python.tickets[0]!, status: "done", updatedAt: 2 };
  python.stopped = false;
  const again = start();
  await connected(again);
  await soon(() => expect(states()).toEqual(["failed"]));
  expect(nexus.messages).toEqual([]);
}, 30_000);

it("asks nothing for as long as nothing happens, and nothing on this computer passes through the Gateway", async () => {
  const { nexus, host, onTicket, to, states } = await ready({ tellsAnswers: false });
  await host.comments.openWithEntry!(onTicket(), {}, first("One", to(IGOR)));
  await soon(() => expect(states()).toHaveLength(1));
  await soon(() => expect(nexus.rows("ref_counters").map(row => row.name)).toContain("answers_before_inbox"));
  nexus.reply(IGOR, "TH-1:001 Two");
  await soon(() => expect(nexus.rows("comment_entries")).toHaveLength(2));
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(nexus.http).toEqual([]);
  nexus.reset();
  await new Promise(resolve => setTimeout(resolve, 9000));
  expect([nexus.calls, nexus.http]).toEqual([[], []]);
}, 30_000);
