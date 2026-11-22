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

const envelope = '{"type":"message-thread","source":"action-board","payload":{"id":"T-63/TH-1","type":"task","seq":0,"content":"Can you check?"}}';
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
  it.each([
    ["dm", envelope, true], ["dm", "\u00a0" + envelope + "\u00a0", true], ["thread", envelope, false], ["session", envelope, false],
    ["dm", JSON.stringify(instructed), true],
    ["dm", header + "\nCan you check?", false],
    ["session", '<nexus from="pat" kind="dm">' + envelope + '</nexus>', true],
  ] as const)("projects a task tile and its text in %s", async (mode, body, mine) => {
    const ctx = fakeCtx();
    plugin.activate(ctx);
    const row = transcriptRow(mode, body, mine);
    const Renderer = getSpecialChatRowRenderer(row);
    if (!Renderer) throw new Error("Expected an active tile renderer");
    const { container } = render(<Renderer {...row} />);
    expect(container.querySelector(".nx-signal-tile")).toBeTruthy();
    expect(container.textContent).toContain("TH-1");
    expect(await screen.findByText("Can you check?")).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|payload|python3|lens_thread|<your reply>/);
    fireEvent.click(screen.getByRole("button", { name: /open task T-63/i }));
    expect(ctx.nav.openSurface).toHaveBeenCalledWith("lens.action-board:action-board", { taskRef: "T-63" });
  });

  it.each([
    "{bad json", header, envelope + "\nunrelated", "prose " + envelope,
    envelope.replace('"content":"Can you check?"', '"content":false'),
    envelope.replace('"T-63/TH-1"', '"T-63"'),
  ])("leaves a malformed or partial message as plain text", (body) => {
    const row = transcriptRow("session", body, true);
    expect(row.content).toBe(body);
    expect(row.renderKind).toBeUndefined();
  });
});
