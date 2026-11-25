// @vitest-environment jsdom
// The trace (card T-248, screen 9): in an agent's session lane a Nexus
// delivery no longer draws as a row or chip; one thin mark stays where it
// arrived (several deliveries with nothing between share one), and clicking
// it opens the lane inbox on exactly those items.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import { InboxTraceTurn, LaneInboxContext, NEXUS_INBOX_TRACE_KIND, type LaneInboxController } from "./laneInboxTrace";
import { inboxItemsFromRows } from "./laneInbox";
import { NEXUS_HARNESS_NOTICE_KIND } from "./harnessNotice";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

const ME = "s_trisha";
const dm = (from: string, id: string, body = "hi") =>
  `<nexus from="${from}" kind="agent" scope="dm" id="${id}" target="dm:${ME}">${body}</nexus>`;
const note = (id: string) => `<nexus from="pr-watch" kind="notification" scope="dm" id="${id}">PR #32 passed</nexus>`;

function row(key: string, body: string, extra: Partial<NexusConversationRow> = {}): NexusConversationRow {
  return { key, author: "Earl Tan", authorKind: "human", sessionId: ME, mine: true, when: 1_000, body, ...extra };
}

function contract(rows: NexusConversationRow[], mode: "session" | "thread" | "dm" = "session") {
  return buildNexusChatContract({
    chatPlane: createChatPlaneContract(), mode, target: "trisha", operatorName: "Earl Tan",
    rows, inFlight: false, onSubmit: async () => {},
  });
}

afterEach(cleanup);

describe("a Nexus delivery in an agent's session lane", () => {
  it("no longer renders in the conversation: its text is in no drawn row", () => {
    const built = contract([row("a", dm("paul", "m_1", "Official c41b7476 HELD on three P1s"))]);
    const drawn = built.core.transcript.rows.flatMap((candidate) => candidate.kind === "message" ? [candidate] : []);
    expect(drawn.map((candidate) => candidate.renderKind)).toEqual([NEXUS_INBOX_TRACE_KIND]);
    expect(drawn.some((candidate) => candidate.content.includes("Official"))).toBe(false);
  });

  it("deliveries with nothing between them share one trace; agent text or a tool call starts a new one", () => {
    const built = contract([
      row("a", dm("neon", "m_1"), { when: 1 }),
      row("b", dm("quill", "m_2"), { when: 2 }),
      row("c", note("m_3"), { when: 3 }),
      row("d", "I am on it.", { mine: false, author: "trisha", authorKind: "claude", when: 4 }),
      row("e", dm("neon", "m_4"), { when: 5 }),
      row("f", "", { mine: false, author: "trisha", authorKind: "claude", when: 6, tool: { id: "t1", name: "Bash", status: "done", args: "{}", result: "" } }),
      row("g", dm("paul", "m_5"), { when: 7 }),
    ]);
    const traces = built.core.transcript.rows.flatMap((candidate) =>
      candidate.kind === "message" && candidate.renderKind === NEXUS_INBOX_TRACE_KIND ? [candidate] : []);
    expect(traces.map((trace) => (trace.metadata!.inboxTrace as { items: Array<{ id: string }> }).items.map((item) => item.id)))
      .toEqual([["m_1", "m_2", "m_3"], ["m_4"], ["m_5"]]);
    expect((traces[0]!.metadata!.inboxTrace as { items: unknown[] }).items[2]).toEqual({ id: "m_3", from: "pr-watch", category: "notification" });
  });

  // Reviewer probes (2d574538): the conversation and the inbox share ONE
  // classification of a row.
  it("L3: prose that mentions a nexus tag stays one whole row in the conversation and puts nothing in the inbox", () => {
    const body = 'Hey trisha, why did <nexus from="paul" kind="agent" scope="dm" id="m_q1">test</nexus> fail?';
    const rows = [row("a", body)];
    const drawn = contract(rows).core.transcript.rows.flatMap((candidate) => candidate.kind === "message" ? [candidate] : []);
    expect(drawn).toHaveLength(1);
    expect(drawn[0]!.content).toBe(body);
    expect(drawn[0]).not.toHaveProperty("renderKind");
    expect(inboxItemsFromRows(rows)).toEqual([]);
  });

  it("L2: a pasted subagent report quoting a nexus tag is a subagent report row and no inbox item", () => {
    const body = '<pasted_content id="7be1">\n<agent-message from="a92353a51fb90c00c">\nI saw <nexus from="paul" kind="agent" scope="dm" id="m_q2">x</nexus> in the lane.\n</agent-message>\n</pasted_content id="7be1">';
    const rows = [row("a", body)];
    const drawn = contract(rows).core.transcript.rows.flatMap((candidate) => candidate.kind === "message" ? [candidate] : []);
    expect(drawn.map((candidate) => candidate.renderKind)).toEqual([NEXUS_HARNESS_NOTICE_KIND]);
    expect(inboxItemsFromRows(rows)).toEqual([]);
  });

  it("channels and DMs keep their own rows: the inbox is only for an agent's session lane", () => {
    const built = contract([row("a", dm("paul", "m_1"))], "thread");
    expect(built.core.transcript.rows.some((candidate) => candidate.kind === "message" && candidate.renderKind === NEXUS_INBOX_TRACE_KIND)).toBe(false);
  });
});

describe("the trace", () => {
  const items = [
    { id: "m_1", from: "neon", category: "message" as const },
    { id: "m_2", from: "quill", category: "message" as const },
    { id: "m_3", from: "neon", category: "message" as const },
  ];
  const when = new Date(2026, 10, 25, 14, 39).getTime();

  function renderTrace(controller: LaneInboxController | null) {
    return render(
      <LaneInboxContext.Provider value={controller}>
        <InboxTraceTurn role="system" content="" timestamp={when} metadata={{ laneOwner: "trisha", inboxTrace: { items, when } }} />
      </LaneInboxContext.Provider>,
    );
  }

  it("shows the inbox glyph, who, how many and when (the Gateway's time of its newest item, as the inbox has it)", () => {
    const { container } = renderTrace({ openOn: vi.fn(), tracedIds: null, timeOf: (id) => (id === "m_2" ? when : null) });
    expect(container.querySelector(".nx-inbox-trace-glyph")).not.toBeNull();
    expect(container.querySelectorAll(".nx-inbox-trace-avatars .nx-identicon")).toHaveLength(2);
    expect(container.querySelector(".nx-inbox-trace-count")!.textContent).toBe("3");
    expect(container.querySelector(".nx-inbox-trace-when")!.textContent).toMatch(/2:39/);
  });

  it("shows no time when none of its items is dated (the turn's own time is when Lens received it)", () => {
    const { container } = renderTrace({ openOn: vi.fn(), tracedIds: null, timeOf: () => null });
    expect(container.querySelector(".nx-inbox-trace-when")).toBeNull();
  });

  it("pointer on it says who: received here, each sender with a count", () => {
    renderTrace(null);
    const button = screen.getByRole("button", { name: "trisha received 3 messages here. Open them in the inbox." });
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseEnter(button);
    const tip = screen.getByRole("tooltip");
    expect(tip.textContent).toContain("trisha received 3 messages here");
    expect(tip.textContent).toContain("neon 2");
    expect(tip.textContent).toContain("quill 1");
    fireEvent.mouseLeave(button);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("a click opens the inbox on exactly those items", () => {
    const openOn = vi.fn();
    renderTrace({ openOn, tracedIds: null, timeOf: () => when });
    fireEvent.click(screen.getByRole("button", { name: /Open them in the inbox/ }));
    expect(openOn).toHaveBeenCalledExactlyOnceWith(["m_1", "m_2", "m_3"], when);
  });

  it("stays lit while the inbox is open on its items", () => {
    const { container } = renderTrace({ openOn: vi.fn(), tracedIds: new Set(["m_2"]) });
    expect(container.querySelector("[data-testid='nexus-inbox-trace']")!.getAttribute("data-on")).toBe("true");
  });
});
