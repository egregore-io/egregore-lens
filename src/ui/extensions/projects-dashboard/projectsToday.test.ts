import { expect, it, vi } from "vitest";
import type { PersistedActionItem } from "@/ui/extensions/host";
import { agentNames, agentsAtWork, counted, standingStill, waited } from "./projectsToday";

vi.mock("@/ui/extensions/host", () => ({
  actionItemKind: ({ status }: { status: string }) =>
    ({ in_progress: "active", in_review: "review", on_hold: "waiting", paused: "waiting", done: "done" })[status] ?? "not_started",
  countedActionItems: (items: unknown[]) => items,
}));

const DAY = 86_400_000, NOW = 100 * DAY;
const ONE = { id: "one", name: "One" }, TWO = { id: "two", name: "Two" };
const member = (label: string, more = {}) => ({ linkId: `link-${label}`, label, state: "online", activity: "working", ...more });
const fleet = (...members: ReturnType<typeof member>[]) => ({
  members, links: members.map(m => ({ id: m.linkId, target_id: `a_${m.label}` })), loaded: true, open: vi.fn(),
});
const fleets = (value: object) => new Map(Object.entries(value)) as never;
let n = 0;
const ticket = (more: object) => {
  n += 1;
  return { id: `t${n}`, ref: `T-${n}`, title: `Ticket ${n}`, status: "in_progress", egregoreProjectId: "one", assignee: { id: "a_scout" }, updatedAt: NOW - 3 * DAY, ...more } as unknown as PersistedActionItem;
};
const still = (tickets: PersistedActionItem[], map: never, waiting: string[] = []) =>
  standingStill({ projects: [ONE, TWO], fleets: map, tickets, waiting: new Set(waiting), now: NOW }).map(entry => entry.text);

it("counts and waits in words", () => {
  expect(counted(1, "thing needs", "things need")).toBe("one thing needs");
  expect(counted(12, "thing needs", "things need")).toBe("12 things need");
  expect([20_000, 20 * 60_000, 5 * 3600_000, DAY, 7 * DAY].map(waited)).toEqual(["just now", "20 min", "5 h", "1 day", "7 days"]);
});

it("names an agent by its label and never shows an id nobody here has", () => {
  const nameOf = agentNames(fleets({ one: fleet(member("scout")) }));
  expect(nameOf("a_scout")).toBe("scout");
  expect(nameOf("a_s_0123456789abcdef0123456789abcdef")).toBe("An agent");
});

it("lists each working agent once, with its own word, else its one ticket, else its name", () => {
  const mine = ticket({ assignee: { id: "a_scout" }, title: "The plan" });
  const shared = fleet(member("scout"), member("sailor", { currentWork: "Checking panes" }), member("gardener"), member("rest", { activity: "idle" }));
  const list = agentsAtWork([ONE, TWO], fleets({ one: shared, two: fleet(member("sailor", { currentWork: "Checking panes" })) }), [mine]);
  expect(list.map(({ name, text }) => [name, text])).toEqual([["scout", "The plan"], ["sailor", "Checking panes"], ["gardener", "gardener"]]);
  // Two tickets in progress: which one is current is not known, so neither is claimed.
  expect(agentsAtWork([ONE], fleets({ one: fleet(member("scout")) }), [mine, ticket({})])[0].text).toBe("scout");
  // It names its ticket: that ticket's title says it.
  expect(agentsAtWork([ONE], fleets({ one: fleet(member("scout", { currentWork: mine.ref! })) }), [mine, ticket({})])[0].text).toBe("The plan");
});

it("says a begun ticket stands still when nobody works on it and nothing changed for a day", () => {
  const resting = fleets({ one: fleet(member("scout", { activity: "idle" })) });
  expect(still([ticket({ title: "Quiet" })], resting)).toEqual(["Quiet"]);
  // An agent that is online and has nothing to do carries no activity at all.
  expect(still([ticket({ title: "Quiet" })], fleets({ one: fleet(member("scout", { activity: undefined })) }))).toEqual(["Quiet"]);
  expect(still([ticket({ title: "Held", blocked: true })], resting)).toEqual(["Held is blocked"]);
  expect(still([ticket({})], fleets({ one: fleet(member("scout")) }))).toEqual([]);
  expect(still([ticket({ updatedAt: NOW - DAY / 2 }), ticket({ latestUpdate: { createdAt: NOW - 60_000 } })], resting)).toEqual([]);
  expect(still(["todo", "done", "paused"].map(status => ticket({ status })), resting)).toEqual([]);
  const asked = ticket({});
  expect(still([asked], resting, [asked.id])).toEqual([]);
});

it("says nothing about a ticket whose agent or project cannot be read", () => {
  expect(still([ticket({})], fleets({ one: fleet(member("scout", { state: "unavailable", activity: undefined })) }))).toEqual([]);
  expect(still([ticket({})], fleets({ one: { ...fleet(member("scout")), members: [] } }))).toEqual([]);
  expect(still([ticket({})], fleets({ one: { ...fleet(), loaded: false } }))).toEqual([]);
});

it("puts several tickets without anybody into one line for their project", () => {
  const nobody = { assignee: { id: "" } };
  expect(still([ticket(nobody), ticket(nobody), ticket({ ...nobody, egregoreProjectId: "two", title: "Alone" })],
    fleets({ one: fleet(), two: fleet() }))).toEqual(["Two tickets, and nobody on them", "Alone"]);
});
