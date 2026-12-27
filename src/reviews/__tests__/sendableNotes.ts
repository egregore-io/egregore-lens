// A page under review whose notes went out to one agent.
import { writeFileSync } from "node:fs";
import { reviewStore } from "./reviewStore";

export async function sendableNotes() {
  const world = reviewStore();
  const file = world.file("brief.html", "<p>Old</p>");
  const desk = world.client();
  const phone = world.client("phone");
  const { file_id: fileId, project_id: projectId } = await desk.open({ path: file });
  const me = { fileId, projectId };
  const agent = { senderId: "Editor", source: "local", providerId: "nexus", integrationId: "nexus", kind: "nexus-agent" };
  return {
    ...world, desk, phone, me, agent,
    pin: async (body: string) => (await desk.note(me, { version: 1, page: 1, rect: [0, 0, 1, 1], body })).created_thread_id!,
    async send(thread: string, version: number) {
      const entry = await desk.sendEntry(me, thread, { version });
      for (const sent of await desk.address(me, thread, entry.id, ["Editor"])) await desk.receipt(me, thread, sent, "accepted_by_bus");
    },
    answer: (thread: string, input: object) => desk.agentReturn(me, thread, agent, { body: "Done as asked.", message: null, baseVersion: 1, ...input }),
    async changeFile(text: string) {
      writeFileSync(file, text);
      await desk.open({ path: file });
    },
    /** Address and words of every message, in the order in which they were written. */
    addresses: () => world.nexus.rows("comment_entries").map(({ address, body }) => [address, body]),
    kept: () => JSON.stringify(["comment_entries", "review_versions", "review_marks", "review_sends"].map(world.nexus.rows)),
    /** Somebody else's reply, written past the commands. */
    async write(thread: string, address: string, body: string) {
      const subject = "file:" + fileId;
      const { revision } = await desk.store.read({ subject, table: "review_files", limit: 1 });
      await desk.store.batch({ subject, mutationId: crypto.randomUUID(), expectedRevision: revision, operations: [{ table: "comment_entries", op: "insert", row: {
        id: address, thread_id: thread, address, number: world.nexus.rows("comment_entries").filter((row) => row.thread_id === thread).length + 1, kind: "reply", body, created_at: 1, author_type: "agent", author_id: "Editor",
        author_label: "Editor", source: "relay", relay_provider_id: "nexus", relay_message_id: address } }] });
    },
  };
}
