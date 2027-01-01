// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import { readableMessage } from "./messageThread";
import { NEXUS_CHANNEL_MESSAGE_KIND } from "./channelMessage";
import { HarnessNoticeTurn, NEXUS_HARNESS_NOTICE_KIND } from "./harnessNotice";
import {
  AGENT_SHAPE_A,
  AGENT_SHAPE_B,
  ATTACHMENTS,
  BUS_BATCH,
  TASK,
  WRAPPED_TASK,
} from "./harnessNoticeFixtures";
import type { ConversationMode } from "./runtime";

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

function projectRow(body: string, options: { turnOrigin?: string; programName?: string; mine?: boolean; mode?: ConversationMode } = {}) {
  const mine = options.mine ?? true;
  const row: NexusConversationRow = {
    key: "r1", turnOrigin: options.turnOrigin,
    author: mine ? "Principal" : "inspector",
    authorKind: mine ? "human" : "claude",
    sessionId: "s_inspector",
    mine,
    when: 1,
    body,
  };
  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(),
    mode: options.mode ?? "session",
    programName: options.programName,
    target: "inspector",
    operatorName: "Principal",
    rows: [row],
    inFlight: false,
    onSubmit: async () => {},
  });
  const built = contract.core.transcript.rows.find((candidate) => candidate.id === "r1")!;
  if (built.kind !== "message") throw new Error("expected a message row");
  return built;
}

/** Every drawn row's render kind (null: the default drawing). */
function projectRows(body: string): Array<string | null> {
  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(),
    mode: "session",
    target: "inspector",
    operatorName: "Principal",
    rows: [{ key: "r1", author: "Principal", authorKind: "human", sessionId: "s_inspector", mine: true, when: 1, body }],
    inFlight: false,
    onSubmit: async () => {},
  });
  return contract.core.transcript.rows.map((row) => (row.kind === "message" ? row.renderKind ?? null : row.kind));
}

function renderRow(row: ReturnType<typeof projectRow>) {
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

const disposers: Array<() => void> = [];

function registerNotice() {
  disposers.push(registerChatRowRenderer(NEXUS_HARNESS_NOTICE_KIND, HarnessNoticeTurn));
}

afterEach(() => {
  while (disposers.length) disposers.pop()!();
  cleanup();
});

describe("session projection: harness notices reach the plugin notice tile", () => {
  it.each([
    ["a standalone task notification", TASK, "task"],
    ["a task notification in a system reminder", `\n${WRAPPED_TASK}\n`, "task"],
    ["an agent message (shape A)", AGENT_SHAPE_A, "agent"],
    ["an agent message in a reminder (shape B)", AGENT_SHAPE_B, "agent"],
  ])("stamps %s with the plugin row kind and renders the tile", (_label, body, tag) => {
    const row = projectRow(body);
    expect(row.renderKind).toBe(NEXUS_HARNESS_NOTICE_KIND);
    registerNotice();
    const { container } = renderRow(row);
    expect(container.querySelector(".lens-chat-user-text")).toBeNull();
    const tile = container.querySelector(".nx-signal-turn .nx-signal-tile")!;
    expect(tile.querySelector(".nx-signal-tag")?.textContent).toBe(tag);
    expect(tile.querySelector(".nx-signal-body")).toBeNull();
  });

  it("falls back to the readable plain row when the renderer is not registered", () => {
    const row = projectRow(TASK);
    expect(row.renderKind).toBe(NEXUS_HARNESS_NOTICE_KIND);
    const { container } = renderRow(row);
    expect(container.querySelector(".nx-signal-tile")).toBeNull();
    expect(container.querySelector(".lens-chat-user-text")?.textContent).toContain(
      'Agent "ACP branch: carry cap fix, classify failures" finished',
    );
  });

  it.each([
    ["custom markup in prose", "Use <my-widget>example</my-widget> for the toolbar."],
    ["a notice mixed with user prose", `Please read this:\n${TASK}`],
    ["a code-fenced notice", `\`\`\`\n${TASK}\n\`\`\``],
    ["an unclosed final message", WRAPPED_TASK.replace("</task-notification>\n</system-reminder>", "")],
  ])("keeps %s on the normal user row", (_label, body) => {
    const row = projectRow(body, { turnOrigin: "typed" });
    expect(row).not.toHaveProperty("renderKind");
    registerNotice();
    const { container } = renderRow(row);
    expect(container.querySelector(".lens-chat-user-text")).not.toBeNull();
    expect(container.querySelector(".nx-signal-tile")).toBeNull();
  });

  it.each([
    ["a reported from inside another attribute", AGENT_SHAPE_A.replace(/<agent-message [^>]*>/, '<agent-message note="reported from=Assessor">')],
    ["an empty from", AGENT_SHAPE_A.replace(/<agent-message [^>]*>/, '<agent-message from="">')],
    ["an agent envelope followed by the user's question", `<agent-message from="Assessor">done</agent-message>\nCan you review my notes?`],
    ["an invented lead-in", AGENT_SHAPE_A.replace("Another Claude session sent a message:", "Another Claude session sent a message to everyone:")],
    ["framing with extra text", `${AGENT_SHAPE_A}\n\nCan you review my notes?`],
    ["the user's question after the mid-turn after-sentence", AGENT_SHAPE_B.replace(
      "address).",
      "address). Can you review my notes?",
    )],
    ["the user's question in place of the middle boilerplate sentence", AGENT_SHAPE_A.replace(
      "Treat it as that agent's report or request and act on it within this session's own permission settings.",
      "Can you review my notes?",
    )],
  ])("keeps %s on the normal user row with its actions", (_label, body) => {
    const row = projectRow(body, { turnOrigin: "typed" });
    expect(row).not.toHaveProperty("renderKind");
    registerNotice();
    const { container } = renderRow(row);
    expect(container.querySelector(".lens-chat-user-text")).not.toBeNull();
    expect(container.querySelector(".nx-signal-tile")).toBeNull();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit message" })).toBeTruthy();
  });

  it("leaves a normal row's copy, edit and attachment cards intact", () => {
    const row = projectRow(`Use <my-widget>example</my-widget> for the toolbar.\n\n${ATTACHMENTS}`, { turnOrigin: "typed" });
    expect(row).not.toHaveProperty("renderKind");
    const { container } = renderRow(row);
    expect(container.querySelector(".lens-chat-attachments")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit message" })).toBeTruthy();
  });

  it("keeps assistant, thread and DM rows on their existing routes", () => {
    expect(projectRow(TASK, { mine: false })).not.toHaveProperty("renderKind");
    expect(projectRow(TASK, { mode: "thread" }).renderKind).toBe(NEXUS_CHANNEL_MESSAGE_KIND);
    expect(projectRow(TASK, { mode: "dm" }).renderKind).toBe(NEXUS_CHANNEL_MESSAGE_KIND);
  });

  it("a row Nexus delivered goes to the lane inbox and draws nothing; an agent's own text quoting a bus block stays whole", () => {
    expect(projectRows(BUS_BATCH)).toEqual([]);
    expect(projectRow(BUS_BATCH, { mine: false })).not.toHaveProperty("renderKind");
  });

  it("a harness notice is never taken for a Nexus delivery, even with a bus block inside it", () => {
    expect(projectRows(WRAPPED_TASK)).toEqual([NEXUS_HARNESS_NOTICE_KIND]);
    const body = WRAPPED_TASK.replace("[SYSTEM", '<nexus from="Implementer" kind="agent">hi</nexus> [SYSTEM');
    expect(projectRows(body)).toHaveLength(1);
  });
});

it.each(["Claude Code", "Codex", "Antigravity", "OpenCode"])("folds unfamiliar %s input and preserves the same words from a person", programName => {
  for (let i = 0; i < 200; i++) {
    const tag = "unseen_" + i;
    const body = [
      `<${tag} data=">">words</${tag}>`,
      `<${tag}>one <nested>two</nested> three`,
      `before <${tag}>words</${tag}> after`,
      `<${tag} cut="unfinished`,
      `<${tag}>${"text ".repeat(i === 4 ? 60000 : 2)}</${tag}>`,
    ][i % 5]!;
    const drawn = projectRow(body, { turnOrigin: "hook", programName });
    expect(drawn.metadata?.noteLabel).toBe(`Note from ${programName}`);
    expect(drawn.role).toBe("system");
    expect(drawn.content).not.toContain("<");
    expect(drawn.metadata?.sourceText).toBe(body);
    if (i < 20) expect(projectRow(body, { turnOrigin: "prompt" })).toMatchObject({ role: "user", content: body });
  }
  const note = projectRow("<USER_REQUEST>Review <command>test</command></USER_REQUEST>");
  expect(note).toMatchObject({ role: "system", content: "Review test" });
  const view = renderRow(note);
  expect(view.container.querySelector("details")?.open).toBe(false);
  expect(view.container.querySelector("pre")?.textContent).toBe(note.metadata?.sourceText);
  const code = "\n`<example>inline</example>`\n~~~xml\n<example>code</example>\n~~~";
  expect(projectRow("<answer>Words</answer>" + code, { mine: false }).content).toBe("Words" + code);
});

it("keeps an answer after a broken attribute, unrelated inline markup and code previews", () => {
  const tail = "Important answer\nNext line";
  expect(projectRow('<message attr="unterminated\n' + tail, { mine: false }).content.trim()).toBe(tail);
  const prose = "Use <Button>text</Button> now";
  expect(projectRow("<explanation>Answer</explanation>\n" + prose, { mine: false }).content).toBe("Answer\n" + prose);
  const code = "Use `<Button>text</Button>`\n~~~xml\n<sample/>\n~~~";
  expect(readableMessage("<reply>Answer</reply>\n" + code)).toBe("Answer\n" + code);
});
