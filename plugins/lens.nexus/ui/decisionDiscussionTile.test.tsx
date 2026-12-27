// @vitest-environment jsdom
// A decision's comment (C39 `message-thread`, payload type `decision`, id
// `D-<n>/TH-<m>`) draws as the same comment tile a task's does, through the
// real plugin activation, chat contract and registered row renderer. Anything
// else stays a plain message.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { getSpecialChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { quoteFromRow } from "@/ui/features/chat/quotes/chatQuotes";
import { buildNexusChatContract } from "./chatContract";
import plugin from "./index";
import { rowInboxItems } from "./laneInbox";
import type { PluginContext } from "./plugin-api";
import type { ConversationMode } from "./runtime";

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

const envelope = '{"type":"message-thread","source":"action-board","payload":{"id":"D-12/TH-3","type":"decision","seq":0,"content":"Postgres or **SQLite**?"}}';
const header = '{"type":"message-thread","source":"action-board","payload":{"id":"D-12/TH-3","type":"decision"}}';
const instructed = JSON.parse(envelope);
instructed.payload.reply = 'python3 -I /opt/lens_thread.py --home /data/lens reply D-12/TH-3 "<your reply>"';
instructed.payload.history = 'python3 -I /opt/lens_thread.py --home /data/lens history D-12/TH-3';
const asSent = 'User, on D-12 "Which store?", open (TH-3):\n"Postgres or **SQLite**?"\nReply here. More: lens thread history TH-3';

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

afterEach(() => {
  cleanup();
  plugin.deactivate?.();
});

describe("Action Board decision discussion messages", () => {
  it.each([
    ["dm", envelope, true], ["dm", JSON.stringify(instructed), true], ["dm", asSent, true], ["thread", asSent, false], ["session", envelope, false],
  ] as const)("draws a decision's comment in a %s as one line that leads there (%#)", (mode, body, mine) => {
    const ctx = fakeCtx();
    plugin.activate(ctx);
    const row = transcriptRow(mode, body, mine);
    const Renderer = getSpecialChatRowRenderer(row);
    if (!Renderer) throw new Error("Expected an active renderer");
    const { container } = render(<Renderer {...row} />);
    expect(container.textContent).toBe(`${mine ? "User" : "Pat"} commented on D-12`);
    expect(JSON.stringify(row)).not.toMatch(/SQLite|Reply here|message-thread|lens_thread/);
  });

  it("draws an agent's answer on a decision as the Action Board card", async () => {
    const ctx = fakeCtx();
    plugin.activate(ctx);
    const row = transcriptRow("dm", header + "\nPostgres or **SQLite**?", false);
    const Renderer = getSpecialChatRowRenderer(row)!;
    const { container } = render(<Renderer {...row} />);
    expect(container.querySelector(".nx-abc-title")?.textContent).toBe("Action Board · answer by Pat on D-12");
    expect((await screen.findByText("SQLite", { selector: "strong" })).closest(".nx-abc-body")).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|payload|T-12/);
    fireEvent.click(screen.getByRole("button", { name: "Open decision D-12" }));
    expect(ctx.nav.openSurface).toHaveBeenCalledExactlyOnceWith(
      "lens.action-board:action-board-decision", { decisionRef: "D-12", threadRef: "TH-3" },
    );
  });

  it("a decision comment Nexus delivered into a session lane goes to the lane inbox, keeping its decision reference", () => {
    const body = '<nexus from="Gateway Operator" kind="dm" id="m_d12">' + JSON.stringify(instructed) + '</nexus>';
    const row = { key: "r1", body, mine: true, sessionId: "s_pat", author: "User", authorKind: "human", when: 1 };
    const [item] = rowInboxItems(row);
    expect(item).toMatchObject({ from: "Gateway Operator", discussion: { decisionRef: "D-12", threadRef: "TH-3" } });
    expect(item!.body).toBe("Commented on D-12");
    const chat = buildNexusChatContract({
      mode: "session", target: "pat", chatPlane: createChatPlaneContract(), operatorName: "User",
      rows: [row], inFlight: false, onSubmit: async () => {},
    });
    expect(chat.core.transcript.rows).toEqual([]);
  });

  it("quotes a decision comment from its comment thread, as a task's", () => {
    plugin.activate(fakeCtx());
    const row = transcriptRow("dm", envelope, false);
    expect(row.metadata).toMatchObject({ decisionDiscussion: { decisionRef: "D-12", threadRef: "TH-3", sender: "Pat" } });
    expect(row.metadata).not.toHaveProperty("taskDiscussion");
    expect(quoteFromRow(row, { text: "Postgres?" })).toMatchObject({
      author: "Pat", where: { kind: "comment-thread", id: "D-12/TH-3" },
    });
  });

  it.each([
    "{bad json", envelope + "\nunrelated", "prose " + envelope,
    envelope.replace('"content":"Postgres or **SQLite**?"', '"content":false'),
    envelope.replace('"seq":0', '"seq":"bad"'),
    envelope.replace('"D-12/TH-3"', '"D-12"'),
  ])("leaves a malformed, mismatched or unknown decision message as plain text", (body) => {
    const row = transcriptRow("session", body, true);
    expect(row.content).toBe(body);
    expect(row.renderKind).toBeUndefined();
  });
});
