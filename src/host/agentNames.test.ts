// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { closeDesks, desk, IGOR, KATE } from "./__tests__/desk";
import { threadCli } from "./threadCli";

afterEach(closeDesks);

it("files an answer of an agent that nobody asked under the agent's name", async () => {
  const { start, connected, onTicket, said, nexus } = await desk();
  const host = start();
  await connected(host);
  const { thread } = await host.comments.openWithEntry!(onTicket(), {}, { requestId: crypto.randomUUID(), body: "Who knows?" });
  const answer = await threadCli(host.visit()!).answer({ method: "comments.agent_reply", agentId: IGOR, args: { ref: "T-1/TH-1:001", body: "I do" } });
  expect(answer).toMatchObject({ ok: true });
  expect(await said(host, thread.id)).toEqual([["TH-1:001", "User", "Who knows?"], ["TH-1:001:001", "Igor", "I do"]]);
  expect(nexus.calls.filter(({ method }) => method === "agent.show")).toHaveLength(1);
}, 20_000);

it("shows the name where an ID was kept as one, and never an ID that Nexus does not know", async () => {
  const { start, connected, onTicket, said, nexus } = await desk();
  const host = start();
  await connected(host);
  const { thread } = await host.comments.openWithEntry!(onTicket(), {}, { requestId: crypto.randomUUID(), body: "Who knows?" });
  const { store } = host.visit()!;
  const subject = JSON.stringify(["lens.action-board", "task", 1, "ticket"]);
  const { revision } = await store.read({ subject, table: "comment_threads", limit: 1 });
  const gone = "a_s_" + "9".repeat(32);
  await store.batch({ subject, expectedRevision: revision, mutationId: "former", operations: [{ op: "insert", table: "comment_entries",
    rows: [KATE, gone].map((agent, at) => ({ id: "e" + at, thread_id: thread.id, number: at + 2, address: "TH-1:00" + (at + 2), author_type: "agent",
      author_id: agent, author_label: agent, source: "relay", relay_provider_id: "lens.nexus", relay_message_id: "m" + at, kind: "reply", body: "Yes", created_at: 9 })) }] });
  expect((await said(host, thread.id)).map(([, label]) => label)).toEqual(["User", "Kate", "Agent"]);
  expect(nexus.rows("comment_entries").map(row => row.author_label)).toEqual(["User", KATE, gone]);
  nexus.agents.set(gone, "Rue");
  expect((await said(host, thread.id)).map(([, label]) => label)).toEqual(["User", "Kate", "Rue"]);
}, 20_000);
