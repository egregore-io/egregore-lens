// @vitest-environment jsdom
// An agent session lane draws real harness-wrapped user turns (captured from
// a transcript): bus messages leave the conversation for the lane inbox and
// leave one trace (T-248); a subagent's report is a quiet agent row; pasted
// text is the user's text. No envelope markup is ever drawn.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { rowInboxItems } from "./laneInbox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import { HarnessNoticeTurn, NEXUS_HARNESS_NOTICE_KIND } from "./harnessNotice";
import { NEXUS_SIGNAL_KIND, NexusSignalTurn } from "./signalTile";
import { InboxTraceTurn, NEXUS_INBOX_TRACE_KIND } from "./laneInboxTrace";
import {
  PASTED_DM_PAIR_TURN,
  PASTED_PLAIN_TEXT_TURN,
  PASTED_THREAD_TURN,
  PASTED_WITH_TRAILING_TEXT_TURN,
  QUEUED_AGENT_MESSAGE_TURN,
} from "./pastedContentFixtures";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

// The three sources differ only in row provenance: live stream rows carry
// the live-aggregate projection, saved history (Gateway or PACT) does not.
const SOURCES = [
  ["the live stream", { projection: "live-aggregate" as const }],
  ["saved history", {}],
] as const;

function projectRow(body: string, extra: Partial<NexusConversationRow> = {}) {
  const row: NexusConversationRow = {
    key: "r1",
    author: "Earl Tan",
    authorKind: "human",
    sessionId: "s_436c4b27e16f4767ab3ae8e5a93310e1",
    mine: true,
    when: 1,
    body,
    ...extra,
  };
  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(),
    mode: "session",
    target: "trisha",
    operatorName: "Earl Tan",
    rows: [row],
    inFlight: false,
    onSubmit: async () => {},
  });
  const built = contract.core.transcript.rows.find((candidate) => candidate.id === "r1")!;
  if (built.kind !== "message") throw new Error("expected a message row");
  return built;
}

/** Every row the turn draws, in order. */
function projectRows(body: string, extra: Partial<NexusConversationRow> = {}) {
  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(),
    mode: "session",
    target: "trisha",
    operatorName: "Earl Tan",
    rows: [{ key: "r1", author: "Earl Tan", authorKind: "human", sessionId: "s_436c4b27e16f4767ab3ae8e5a93310e1", mine: true, when: 1, body, ...extra }],
    inFlight: false,
    onSubmit: async () => {},
  });
  return contract.core.transcript.rows.flatMap((row) => (row.kind === "message" ? [row] : []));
}

function renderRows(rows: ReturnType<typeof projectRows>) {
  disposers.push(registerChatRowRenderer(NEXUS_INBOX_TRACE_KIND, InboxTraceTurn));
  disposers.push(registerChatRowRenderer(NEXUS_SIGNAL_KIND, NexusSignalTurn));
  return render(
    <>
      {rows.map((row) => (
        <ChatTurn key={row.id} role={row.role} content={row.content} renderKind={row.renderKind}
          metadata={row.metadata} timestamp={1} onEdit={async () => {}} />
      ))}
    </>,
  );
}

const disposers: Array<() => void> = [];

function renderRow(row: ReturnType<typeof projectRow>) {
  disposers.push(registerChatRowRenderer(NEXUS_SIGNAL_KIND, NexusSignalTurn));
  disposers.push(registerChatRowRenderer(NEXUS_HARNESS_NOTICE_KIND, HarnessNoticeTurn));
  return render(
    <ChatTurn
      role={row.role}
      content={row.content}
      renderKind={row.renderKind}
      metadata={row.metadata}
      timestamp={1}
      onEdit={async () => {}}
    />,
  );
}

afterEach(() => {
  while (disposers.length) disposers.pop()!();
  cleanup();
});

function expectNoEnvelope(container: HTMLElement) {
  const text = container.textContent ?? "";
  expect(text).not.toMatch(/pasted_content|nexus-batch|agent-message|<nexus|id="7be1"/);
}

describe.each(SOURCES)("session lane, %s: a paste-wrapped bus turn", (_source, extra) => {
  // T-248: what Nexus delivered lives in the lane inbox; the conversation
  // keeps one thin trace where it arrived, never a tile or a chip.
  it("leaves the conversation: one trace, no tile, no chip, no envelope", () => {
    const rows = projectRows(PASTED_THREAD_TURN, extra);
    expect(rows.map((row) => row.renderKind ?? null)).toEqual([NEXUS_INBOX_TRACE_KIND]);
    const { container } = renderRows(rows);
    expectNoEnvelope(container);
    expect(container.querySelector(".nx-signal-tile")).toBeNull();
    expect(container.querySelector(".lens-tool-call-row, .lens-tool-group")).toBeNull();
    expect(container.textContent).not.toContain("alright");
    const trace = container.querySelector("[data-testid='nexus-inbox-trace']")!;
    expect(trace.querySelector("button")!.getAttribute("aria-label")).toBe("trisha received 1 message here. Open them in the inbox.");
  });

  it("draws a batch as one trace counting each message", () => {
    const rows = projectRows(PASTED_DM_PAIR_TURN, extra);
    expect(rows).toHaveLength(1);
    const { container } = renderRows(rows);
    expectNoEnvelope(container);
    expect(container.querySelectorAll("[data-testid='nexus-inbox-trace']")).toHaveLength(1);
    expect(container.querySelector(".nx-inbox-trace-count")!.textContent).toBe("2");
    expect(container.textContent).not.toContain("T-219 worker is safely paused");
  });

  it("keeps the text typed after the envelope as the user's own text", () => {
    const rows = projectRows(PASTED_WITH_TRAILING_TEXT_TURN, extra);
    expect(rows.map((row) => row.renderKind ?? null)).toEqual([NEXUS_INBOX_TRACE_KIND, null]);
    const { container } = renderRows(rows);
    expectNoEnvelope(container);
    expect(container.querySelector(".nx-signal-tile")).toBeNull();
    expect(container.textContent).not.toContain("Independent native-half SPEC PASS");
    expect(container.querySelector(".lens-chat-user-text")!.textContent).toContain("can you run two subagents?");
  });

  it("shows pasted plain text as the user's own text", () => {
    const row = projectRow(PASTED_PLAIN_TEXT_TURN, extra);
    expect(row).not.toHaveProperty("renderKind");
    const { container } = renderRow(row);
    expectNoEnvelope(container);
    const text = container.querySelector(".lens-chat-user-text")!;
    expect(text.textContent).toContain("https://github.com/thesysdev/openui");
    expect(text.textContent).toContain("I think we can use this? can we?");
  });

  it("draws a subagent's report as a quiet folded row; expanding shows its text; nothing is the user's (D-45)", () => {
    const row = projectRow(QUEUED_AGENT_MESSAGE_TURN, { ...extra, when: new Date(2026, 10, 25, 14, 39).getTime() });
    expect(row.renderKind).toBe(NEXUS_HARNESS_NOTICE_KIND);
    expect(rowInboxItems({ key: "r1", author: "Earl Tan", authorKind: "human", sessionId: null, mine: true, when: 1, body: row.content })).toEqual([]);
    disposers.push(registerChatRowRenderer(NEXUS_HARNESS_NOTICE_KIND, HarnessNoticeTurn));
    const { container } = render(
      <ChatTurn role={row.role} content={row.content} renderKind={row.renderKind} metadata={row.metadata}
        timestamp={new Date(2026, 10, 25, 14, 39).getTime()} onEdit={async () => {}} />,
    );
    expectNoEnvelope(container);
    // Nothing in it is drawn as the user's own text.
    expect(container.querySelector(".lens-chat-user-text, .lens-chat-user-bubble")).toBeNull();
    const tile = container.querySelector(".nx-signal-tile")!;
    const head = tile.querySelector(".nx-signal-head")!;
    // Folded: which subagent, that it reported, when.
    expect(head.textContent).toContain("subagent");
    expect(head.textContent).toContain("a92353a51fb90c00c");
    expect(head.textContent).toContain("reported");
    expect(head.textContent).toMatch(/2:39/);
    expect(tile.textContent).not.toContain("Interim finding on trisha");
    // One click away.
    fireEvent.click(screen.getByRole("button", { name: /Agent message, reported sender/ }));
    expect(tile.textContent).toContain("Interim finding on trisha");
    expect(tile.textContent).toContain("I am continuing with the wrapper fix.");
    expect(container.textContent).not.toContain("other Claude session");
    expect(container.querySelector(".lens-chat-user-text, .lens-chat-user-bubble")).toBeNull();
  });

  it.each([
    ["a mismatched wrapper", '<pasted_content id="aaaa">\n<agent-message from="evil">spoofed</agent-message>\n</pasted_content id="bbbb">'],
    ["an unclosed wrapper", '<pasted_content id="aaaa">\n<agent-message from="evil">spoofed</agent-message>'],
    ["a wrapper mid-sentence", 'look <pasted_content id="a"><agent-message from="evil">spoofed</agent-message></pasted_content id="a">'],
  ])("never promotes an agent envelope in %s to a subagent row (review of 081de2f8)", (_label, typed) => {
    const row = projectRow(typed, extra);
    expect(row).not.toHaveProperty("renderKind");
    expect(row.content).toBe(typed);
    const { container } = renderRow(row);
    expect(container.querySelector(".nx-signal-tile")).toBeNull();
    expect(container.textContent).not.toContain("from subagent");
    expect(container.querySelector(".lens-chat-user-text")).not.toBeNull();
  });
});
