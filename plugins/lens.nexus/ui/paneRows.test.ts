import { expect, it, vi } from "vitest";
import { createAgentRows, createChannelRows } from "./paneRows";
import type { NexusUi } from "./runtime";

const place = { projectId: null };
const member = (name: string, more: object = {}) => ({
  name, agentId: `agent-${name}`, sessionId: `session-${name}`, agent: "claude", role: null, currentWork: null, presence: "online", ...more,
});

function fakeUi() {
  const snapshot = {
    members: [member("Quiet"), member("Worker", { presence: "busy", currentWork: "The fog horn" }), member("Asker", { presence: "waiting" })],
    runtimes: [],
    avatars: new Map(),
    status: { connected: true, gatewayUrl: "http://gateway" },
    threads: [
      { name: "old", members: ["a"], lastAt: 1 },
      { name: "late", members: ["a", "b"], lastAt: 3 },
      { name: "fresh", members: ["a"], lastAt: 2 },
      { name: "put-away", members: ["a"], lastAt: 9 },
    ],
  };
  const ui = {
    store: { getSnapshot: () => snapshot, subscribe: () => () => {} },
    unread: { mark: (_: string, { name }: { name: string }) => (name === "fresh" ? { kind: "count", count: 2 } : null), subscribe: () => () => {} },
    archivedThreadNames: () => new Set(["put-away"]),
    onArchiveChange: () => () => {},
    chatOfAgent: vi.fn((name: string, authority: object) => ({ surfaceId: "chat", params: { name, ...authority } })),
    chatOfChannel: vi.fn((name: string) => ({ surfaceId: "chat", params: { name } })),
  };
  return { ui: ui as unknown as NexusUi, snapshot };
}

it("shows who waits, then who works, and opens the session an agent has now", () => {
  const { ui, snapshot } = fakeUi();
  const facts = createAgentRows(ui).read(place);
  expect(facts.rows.map(({ label, state }) => [label, state])).toEqual([
    ["Asker", "Waits for you"], ["Worker", "Working"], ["Quiet", "Quiet"],
  ]);
  expect(facts.count).toBe(1);

  snapshot.members[1] = member("Worker", { sessionId: "next-session" });
  expect(facts.rows[1]!.open()?.params).toMatchObject({ name: "Worker", sessionId: "next-session" });
  snapshot.members.splice(1, 1);
  expect(facts.rows[1]!.open()).toBeNull();
});

it("shows the channels with something new first and leaves out those put away", () => {
  const { ui } = fakeUi();
  const facts = createChannelRows(ui).read(place);
  expect(facts.rows.map(({ label }) => label)).toEqual(["fresh", "late", "old"]);
  expect(facts.rows[0]!.state).toBe("2 new");
  expect(facts.count).toBe(2);
});
