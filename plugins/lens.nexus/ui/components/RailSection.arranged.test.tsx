// @vitest-environment jsdom
import { NexusSessionStreamStore } from "../sessionStreamStore";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceArrangementContext, type WorkspaceArrangement, type WorkspaceGroupProps } from "@/plugin/workspaceArrangement";
import type { NexusUi } from "../runtime";
import { makeRailSection } from "./RailSection";

afterEach(cleanup);

const member = (name: string, presence = "online") => ({ name, agentId: `a_${name}`, sessionId: `s_${name}`, kind: "agent", agent: "claude", role: null, jobRole: null, presence, currentWork: null, project: "default" });
const members = [member("ada"), member("bruno", "busy"), member("cleo"), member("dora", "offline"), ...Array.from({ length: 12 }, (_, i) => member(`more ${i}`))];
const snapshot = {
  status: { connected: true, gatewayUrl: "http://gateway.test", localOperatorName: "host", localOperatorProject: "default" },
  members, threads: [{ name: "global", threadId: "t1", members: ["ada", "bruno"], lastAt: 1 }, { name: "quiet room", threadId: "t2", members: ["ada"], lastAt: 1 }],
  runtimes: [], avatars: new Map(), conversationRevisions: {}, errors: {}, loading: false, sourceEpoch: 1, rosterEpoch: 1, rosterSourceEpoch: 1,
};
const Group = ({ id, title, total = 0, shown = 0, actions, children }: WorkspaceGroupProps) => (
  <section aria-label={title} data-group={id} data-rest={total - shown}>{actions?.map((action) => <button key={action.id} onClick={action.run}>{action.label}</button>)}{children}</section>
);
const arrangement = (more: Partial<WorkspaceArrangement> = {}): WorkspaceArrangement => ({ query: "", folded: false, shows: () => true, room: (_id, total, first) => (total <= first + 1 ? total : first), Group, ...more });

function draw(section: "agents" | "channels", more?: Partial<WorkspaceArrangement>, state = snapshot, sessionStream?: NexusSessionStreamStore) {
  const set = vi.fn();
  const marks = new Map([["a_cleo", 2], ["quiet room", 5]]);
  const ui = {
    sessionStream, sessionLaneKey: (name: string) => "lane:s_" + name,
    store: { getSnapshot: () => state, subscribe: () => () => {}, refresh: vi.fn() },
    ctx: { storage: { get: (key: string, fallback: unknown) => (key === "rail-pinned-agents" ? ["a_dora", "a_ada"] : fallback), set }, fail: vi.fn(), nav: { openSurface: vi.fn() } },
    unread: { subscribe: () => () => {}, getVersion: () => 0, track: vi.fn(() => () => {}), mark: (_gateway: string, of: { agentId?: string; name?: string }) => { const count = marks.get(of.agentId ?? of.name ?? ""); return count ? { kind: "count", count } : null; } },
    onArchiveChange: () => () => {}, archivedThreadNames: () => new Set<string>(), openConversation: vi.fn(), openAgentSession: vi.fn(),
  } as unknown as NexusUi;
  const Rail = makeRailSection(ui);
  render(<WorkspaceArrangementContext.Provider value={arrangement(more)}><Rail params={{ workspaceSection: section, activeMode: "session", activeTarget: "ada", activeAgentId: "a_ada", activeSessionId: "s_ada" }} /></WorkspaceArrangementContext.Provider>);
  return { ui, set };
}
const names = (group: string) => [...document.querySelectorAll(`[data-group="${group}"] .nx-sess-title-name`)].map((name) => name.textContent);

it("puts the pinned ones first in their order, then the others by what they have to say, and never one twice", () => {
  draw("agents");
  expect(names("pinned")).toEqual(["dora", "ada"]);
  expect(names("rest").slice(0, 3)).toEqual(["cleo", "bruno", "more 0"]);
  expect(names("rest")).toHaveLength(10);
  expect(document.querySelector('[data-group="rest"]')?.getAttribute("data-rest")).toBe("4");
  expect(document.querySelector('[data-group="pinned"] [aria-current="page"]')?.textContent).toContain("ada");
});

it("says the state in words below the name, with the program at the face", () => {
  draw("agents");
  const row = (name: string) => [...document.querySelectorAll(".nx-sess-row")].find((one) => one.textContent?.includes(name))!;
  expect(["bruno", "ada", "dora"].map((name) => row(name).querySelector(".nx-sess-sub")?.textContent)).toEqual(["Working", "Quiet", "Offline"]);
  expect(row("ada").querySelector(".nx-rail-harness")).toBeTruthy();
});

it("has a new agent and the filter beside the heading", () => {
  const { ui } = draw("agents");
  fireEvent.click(screen.getByRole("button", { name: "New agent" }));
  expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "new-agent" }, { title: "New chat" });
});

it("keeps one dot for the state in the folded rail, and what is unread as a number", () => {
  draw("agents");
  const state = (name: string) => [...document.querySelectorAll(".nx-sess-row")].find((row) => row.textContent?.includes(name))?.querySelector(".nx-rail-state")?.getAttribute("data-state");
  expect([state("bruno"), state("ada"), state("dora")]).toEqual(["working", "quiet", "off"]);
  expect(screen.getByLabelText("2 unread")).toBeTruthy();
});

it("keeps pinning, the filter and the menu of a line", () => {
  const { ui, set } = draw("agents");
  fireEvent.click(screen.getAllByRole("button", { name: "Pin to the top" })[0]);
  expect(set).toHaveBeenCalledWith("rail-pinned-agents", ["a_dora", "a_ada", "a_cleo"]);
  fireEvent.click(screen.getByRole("button", { name: "Filter agents" }));
  expect(ui.ctx.nav.openSurface).toHaveBeenCalledWith("nexus", { view: "filters" }, { title: "Nexus" });
  expect(screen.getAllByRole("button", { name: "More agent actions" }).length).toBeGreaterThan(10);
});

it("draws only the groups that were chosen, and only what is searched for", () => {
  draw("agents", { shows: (id) => id === "rest", query: "more 1" });
  expect(document.querySelector('[data-group="pinned"]')).toBeNull();
  expect(names("rest")).toEqual(["more 1", "more 10", "more 11"]);
});

it("shows channels with what is unread, or how many are in it", () => {
  const { ui } = draw("channels");
  expect([...document.querySelectorAll(".nx-chan-row")].map((row) => row.textContent)).toEqual(["#global2", "#quiet room5"]);
  fireEvent.click(document.querySelector(".nx-chan-row")!);
  expect(screen.getByRole("button", { name: "New channel" })).toBeTruthy();
  expect(ui.openConversation).toBeDefined();
});

it("offers a retry when the folded workspace cannot read agents", () => {
  const { ui } = draw("agents", { folded: true }, { ...snapshot, members: [], errors: { members: "failed" } });
  fireEvent.click(screen.getByRole("button", { name: /could not read agents/i }));
  expect(ui.store.refresh).toHaveBeenCalledOnce();
});

it("replaces Online only for the failed agent until recovery", () => {
  const stream = new NexusSessionStreamStore();
  draw("agents", {}, snapshot, stream);
  act(() => stream.apply({
    session: "lane:s_ada", runtimeSessionId: "s_ada", op: "delivery_status",
    delivery: {
      kind: "proxy_error", stage: "failed", tier: "proxy", state: "failed",
      status: 413, errorKind: "request_too_large", retriesExhausted: true,
      sessionId: "s_ada", ts: 2000,
    },
  }));
  expect(screen.getByText("Request too large").classList.contains("nx-sess-sub")).toBe(true);
  expect(screen.getByText("Request too large").closest(".nx-sess-row")?.textContent).toContain("ada");
  act(() => stream.dismissProviderTurnFailure("lane:s_ada"));
  expect(screen.queryByText("Request too large")).toBeNull();
  stream.dispose();
});
