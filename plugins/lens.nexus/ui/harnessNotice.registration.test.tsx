// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { buildNexusChatContract } from "./chatContract";
import type { ConversationMode } from "./runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import {
  getSpecialChatRowRenderer,
  isSpecialChatRenderKind,
} from "@/ui/features/chat/rendering/chatRenderRegistry";
import { HarnessNoticeTurn, NEXUS_HARNESS_NOTICE_KIND } from "./harnessNotice";
import plugin from "./index";
import { rowInboxItems } from "./laneInbox";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import type { PluginContext } from "./plugin-api";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn(async () => ({ groups: [] })) }),
}));

function fakeCtx(): PluginContext {
  const kv = new Map<string, unknown>();
  return {
    manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
    surfaces: { bind: vi.fn() },
    rail: { bind: vi.fn() },
    commands: { bind: vi.fn() },
    projectIntegrations: { bind: vi.fn() },
    nav: { openSurface: vi.fn() },
    plugins: { bind: vi.fn(async () => {}) },
    backend: { invoke: vi.fn(async () => ({})) },
    storage: {
      has: (key: string) => kv.has(key),
      get: <T,>(key: string, fallback?: T): T | undefined =>
        kv.has(key) ? (kv.get(key) as T) : fallback,
      set: async (key: string, value: unknown) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
      keys: () => [...kv.keys()],
      clear: async () => kv.clear(),
    },
    events: { on: vi.fn(() => vi.fn()) },
    terminal: { open: vi.fn(), registerProvider: vi.fn(() => vi.fn()) },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
}

function noticeRenderer() {
  return getSpecialChatRowRenderer({
    content: "",
    renderKind: NEXUS_HARNESS_NOTICE_KIND,
    role: "user",
  });
}

afterEach(() => {
  cleanup();
  plugin.deactivate?.();
});

describe("harness notice renderer registration", () => {
  it("registers on activation and disposes on deactivation", () => {
    expect(isSpecialChatRenderKind(NEXUS_HARNESS_NOTICE_KIND)).toBe(false);
    plugin.activate(fakeCtx());
    expect(noticeRenderer()).toBe(HarnessNoticeTurn);
    plugin.deactivate?.();
    expect(isSpecialChatRenderKind(NEXUS_HARNESS_NOTICE_KIND)).toBe(false);
  });

  it("re-registers once on reactivation and leaves nothing behind", () => {
    plugin.activate(fakeCtx());
    plugin.activate(fakeCtx());
    expect(noticeRenderer()).toBe(HarnessNoticeTurn);
    plugin.deactivate?.();
    expect(isSpecialChatRenderKind(NEXUS_HARNESS_NOTICE_KIND)).toBe(false);
    plugin.activate(fakeCtx());
    expect(noticeRenderer()).toBe(HarnessNoticeTurn);
  });
});

const envelope = '{"type":"message-thread","source":"action-board","payload":{"id":"T-63/TH-1","type":"task","seq":0,"content":"Can you **check**?"}}';
const header = '{"type":"message-thread","source":"action-board","payload":{"id":"T-63/TH-1","type":"task"}}';
const instructed = JSON.parse(envelope);
instructed.payload.reply = 'python3 -I /opt/lens_thread.py --home /data/lens reply T-63/TH-1 "<your reply>"';
instructed.payload.history = 'python3 -I /opt/lens_thread.py --home /data/lens history T-63/TH-1';

function transcriptRow(mode: ConversationMode, body: string, mine: boolean) {
  const chat = buildNexusChatContract({
    mode, target: "pat", chatPlane: createChatPlaneContract(), operatorName: "User",
    rows: [{ key: "r1", body, mine, sessionId: "s_pat", author: mine ? "User" : "Pat", authorKind: mine ? "human" : "codex", when: 1 }],
    inFlight: false, onSubmit: async () => {},
  });
  const row = chat.core.transcript.rows.find((candidate) => candidate.id === "r1");
  if (row?.kind !== "message") throw new Error("Expected a message");
  return row;
}

describe("Action Board discussion messages", () => {
  // T-1732: in a DM lane the comment is the Action Board's relay card.
  it.each([
    [envelope, true], ["\u00a0" + envelope + "\u00a0", true],
    [JSON.stringify(instructed), true],
    [header + "\nCan you **check**?", false],
  ] as const)("draws a DM's task comment as the Action Board card (%#)", async (body, mine) => {
    const ctx = fakeCtx();
    plugin.activate(ctx);
    const row = transcriptRow("dm", body, mine);
    const Renderer = getSpecialChatRowRenderer(row);
    if (!Renderer) throw new Error("Expected an active card renderer");
    const { container } = render(<Renderer {...row} />);
    const sender = mine ? "User" : "Pat";
    expect(container.querySelector(".nx-abc-title")?.textContent).toBe(`Action Board · comment by ${sender} on T-63`);
    expect(container.querySelector(".nx-abc-thread")?.textContent).toBe("TH-1");
    expect((await screen.findByText("check", { selector: "strong" })).closest(".nx-abc-body")).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|payload|python3|lens_thread|<your reply>/);
    fireEvent.click(screen.getByRole("button", { name: "Open task T-63, comment thread TH-1" }));
    expect(ctx.nav.openSurface).toHaveBeenCalledExactlyOnceWith("lens.action-board:action-board-task", { taskRef: "T-63", threadRef: "TH-1" });
  });

  it.each([
    ["thread", envelope, false], ["session", envelope, false],
  ] as const)("projects a task tile and its text in %s", async (mode, body, mine) => {
    const ctx = fakeCtx();
    plugin.activate(ctx);
    const row = transcriptRow(mode, body, mine);
    const Renderer = getSpecialChatRowRenderer(row);
    if (!Renderer) throw new Error("Expected an active tile renderer");
    const { container } = render(<Renderer {...row} />);
    const head = container.querySelector(".nx-signal-tile .nx-signal-head");
    const sender = body.startsWith("<nexus") ? "Gateway Operator" : mine ? "User" : "Pat";
    expect(head?.querySelector(".nx-signal-glyph")?.textContent).toBe("⬡");
    expect(head?.querySelector(".nx-signal-sum")?.textContent).toContain("nexus");
    expect(head?.querySelector(".nx-signal-chan")?.textContent).toContain("comment");
    expect(head?.querySelector(".lens-tool-envelope-dot")?.textContent).toBe(sender.slice(0, 2).toUpperCase());
    expect(head?.querySelector(".lens-tool-envelope-person")?.textContent).toContain(sender);
    expect(head?.querySelector(".nx-signal-tag")?.textContent).toContain("TH-1");
    expect(head?.querySelector(".nx-signal-tag button")?.textContent).toContain("T-63");
    expect((await screen.findByText("check", { selector: "strong" })).closest(".nx-signal-body")).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|payload|python3|lens_thread|<your reply>/);
    fireEvent.click(screen.getByRole("button", { name: /open task T-63/i }));
    expect(ctx.nav.openSurface).toHaveBeenCalledExactlyOnceWith("lens.action-board:action-board-task", { taskRef: "T-63", threadRef: "TH-1" });
    const toggle = screen.getByRole("button", { name: `Nexus comment from ${sender}` });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(container.querySelector(".nx-signal-body")).toBeNull();
    expect(ctx.nav.openSurface).toHaveBeenCalledTimes(1);
  });

  it("keeps a long discussion collapsed until requested", async () => {
    plugin.activate(fakeCtx());
    const body = "A full review. ".repeat(90);
    const row = transcriptRow("session", JSON.stringify({
      ...instructed, payload: { ...instructed.payload, content: body },
    }), true);
    const Renderer = getSpecialChatRowRenderer(row)!;
    const { container } = render(<Renderer {...row} />);
    expect(container.querySelector(".nx-signal-body")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Nexus comment from User" }));
    expect(await screen.findByText(body.trim())).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|python3|lens_thread/);
  });

  it("a comment Nexus delivered into a session lane goes to the lane inbox whole; the text after it stays in the conversation", async () => {
    plugin.activate(fakeCtx());
    const json = JSON.stringify({
      ...instructed, payload: { ...instructed.payload, content: 'Try the `</nexus>` tag.' },
    });
    const body = `<nexus from="Pat" kind="dm" id="m_c1">${json}</nexus>\nAfter the comment`;
    const [item] = rowInboxItems({ key: "r1", body, mine: true, sessionId: "s_pat", author: "User", authorKind: "human", when: 1 });
    expect(item).toMatchObject({ id: "m_c1", from: "Pat", body: "Try the `</nexus>` tag.", discussion: { taskRef: "T-63", threadRef: "TH-1" } });
    const chat = buildNexusChatContract({
      mode: "session", target: "pat", chatPlane: createChatPlaneContract(), operatorName: "User",
      rows: [{ key: "r1", body, mine: true, sessionId: "s_pat", author: "User", authorKind: "human", when: 1 }],
      inFlight: false, onSubmit: async () => {},
    });
    const rows = chat.core.transcript.rows.filter((candidate) => candidate.kind === "message");
    expect(rows.map((candidate) => candidate.renderKind ?? null)).toEqual([null]);
    const typed = rows[0]!;
    const { container } = render(<ChatTurn role={typed.role} content={typed.content} metadata={typed.metadata} timestamp={1} onEdit={async () => {}} />);
    expect(await screen.findByText("After the comment")).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|payload|python3|lens_thread|<\/nexus>/);
  });

  it.each([
    "{bad json", header, envelope + "\nunrelated", "prose " + envelope,
    envelope.replace('"content":"Can you **check**?"', '"content":false'),
    envelope.replace('"seq":0', '"seq":"bad"'),
    envelope.replace('"T-63/TH-1"', '"T-63"'),
  ])("leaves a malformed or partial message as plain text", (body) => {
    const row = transcriptRow("session", body, true);
    expect(row.content).toBe(body);
    expect(row.renderKind).toBeUndefined();
  });
});
