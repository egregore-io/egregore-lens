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
  // T-1732: in a DM lane the comment is the Action Board's relay card.
  it.each([
    [envelope, true], [JSON.stringify(instructed), true], [header + "\nPostgres or **SQLite**?", false],
  ] as const)("draws a DM's decision comment as the Action Board card (%#)", async (body, mine) => {
    const ctx = fakeCtx();
    plugin.activate(ctx);
    const row = transcriptRow("dm", body, mine);
    const Renderer = getSpecialChatRowRenderer(row);
    if (!Renderer) throw new Error("Expected an active card renderer");
    const { container } = render(<Renderer {...row} />);
    const sender = mine ? "User" : "Pat";
    expect(container.querySelector(".nx-abc-title")?.textContent).toBe(`Action Board · comment by ${sender} on D-12`);
    expect((await screen.findByText("SQLite", { selector: "strong" })).closest(".nx-abc-body")).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|payload|python3|lens_thread|<your reply>|T-12/);
    fireEvent.click(screen.getByRole("button", { name: "Open decision D-12, comment thread TH-3" }));
    expect(ctx.nav.openSurface).toHaveBeenCalledExactlyOnceWith(
      "lens.action-board:action-board-decision", { decisionRef: "D-12", threadRef: "TH-3" },
    );
  });

  it.each([
    ["thread", envelope, false], ["session", envelope, false],
  ] as const)("projects the comment tile with the decision reference in %s", async (mode, body, mine) => {
    const ctx = fakeCtx();
    plugin.activate(ctx);
    const row = transcriptRow(mode, body, mine);
    const Renderer = getSpecialChatRowRenderer(row);
    if (!Renderer) throw new Error("Expected an active tile renderer");
    const { container } = render(<Renderer {...row} />);
    const head = container.querySelector(".nx-signal-tile .nx-signal-head");
    const sender = body.startsWith("<nexus") ? "Gateway Operator" : mine ? "User" : "Pat";
    expect(head?.querySelector(".nx-signal-glyph")?.textContent).toBe("⬡");
    expect(head?.querySelector(".nx-signal-chan")?.textContent).toContain("comment");
    expect(head?.querySelector(".lens-tool-envelope-person")?.textContent).toContain(sender);
    expect(head?.querySelector(".nx-signal-tag")?.textContent).toBe("D-12 · TH-3");
    expect(head?.querySelector(".nx-signal-tag button")?.textContent).toBe("D-12");
    expect((await screen.findByText("SQLite", { selector: "strong" })).closest(".nx-signal-body")).toBeTruthy();
    expect(container.textContent).not.toMatch(/message-thread|payload|python3|lens_thread|<your reply>|T-12/);
    fireEvent.click(screen.getByRole("button", { name: "Open decision D-12, comment thread TH-3 in a side tab" }));
    expect(ctx.nav.openSurface).toHaveBeenCalledExactlyOnceWith(
      "lens.action-board:action-board-decision", { decisionRef: "D-12", threadRef: "TH-3" },
    );
    const toggle = screen.getByRole("button", { name: `Nexus comment from ${sender}` });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(toggle);
    expect(container.querySelector(".nx-signal-body")).toBeNull();
    expect(ctx.nav.openSurface).toHaveBeenCalledTimes(1);
  });

  it("a decision comment Nexus delivered into a session lane goes to the lane inbox, keeping its decision reference", () => {
    const body = '<nexus from="Gateway Operator" kind="dm" id="m_d12">' + JSON.stringify(instructed) + '</nexus>';
    const row = { key: "r1", body, mine: true, sessionId: "s_pat", author: "User", authorKind: "human", when: 1 };
    const [item] = rowInboxItems(row);
    expect(item).toMatchObject({ from: "Gateway Operator", discussion: { decisionRef: "D-12", threadRef: "TH-3" } });
    expect(item!.body).toBe("Postgres or **SQLite**?");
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
    "{bad json", header, envelope + "\nunrelated", "prose " + envelope,
    envelope.replace('"content":"Postgres or **SQLite**?"', '"content":false'),
    envelope.replace('"seq":0', '"seq":"bad"'),
    envelope.replace('"D-12/TH-3"', '"D-12"'),
    envelope.replace('"seq":0', '"seq":0,"decisionId":"d1"'),
  ])("leaves a malformed, mismatched or unknown decision message as plain text", (body) => {
    const row = transcriptRow("session", body, true);
    expect(row.content).toBe(body);
    expect(row.renderKind).toBeUndefined();
  });
});
