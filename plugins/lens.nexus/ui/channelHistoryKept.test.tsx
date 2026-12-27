// @vitest-environment jsdom
// an open channel gets new messages by asking only for what is newer
// than the newest message Lens holds, and appends them without redrawing the
// rows already shown. Opening shows Lens's kept copy at once, also after a
// restart, and only for the Gateway it was kept under. Harness as in
// referenceRowsGateway.test.tsx: fake backend invoke, real NexusUi, real
// makeConversation.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeConversation } from "./components/Conversation";
import { ChannelMessageTurn, NEXUS_CHANNEL_MESSAGE_KIND } from "./channelMessage";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const A = "http://127.0.0.1:7777";
const B = "http://127.0.0.1:8888";
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  disposers.push(registerChatRowRenderer(NEXUS_CHANNEL_MESSAGE_KIND, ChannelMessageTurn));
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

type Entry = { messageId: string; from: string; when: number; summary: null; body: string; clientMessageId?: string; fromSelf?: boolean };
const msg = (id: string, when: number, body: string): Entry => ({ messageId: id, from: "coordinator", when, summary: null, body });

function harness(options: { gateway?: string; kept?: Record<string, Entry[]>; upstream?: Record<string, Entry[]> } = {}) {
  const backend = { gateway: options.gateway ?? A, holdSync: false };
  const kept = options.kept ?? {};
  const upstream = options.upstream ?? { [A]: [msg("m_1", 1000, "first message")], [B]: [msg("m_b", 1000, "only on B")] };
  const calls = { sync: [] as Array<Record<string, unknown>>, whole: 0, cached: 0 };
  const held: Array<() => void> = [];
  const posts: Array<{ args: Record<string, unknown>; resolve: (value: unknown) => void }> = [];
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    if (verb === "status") {
      return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: backend.gateway, recordingMode: "gateway" };
    }
    if (verb === "members") return { members: [
      { name: "coordinator", agentId: "a_t", sessionId: "s_t", agent: "claude", presence: "online" },
      { name: "implementer", agentId: "a_b", sessionId: "s_b", agent: "codex", presence: "online" },
    ] };
    if (verb === "dm_agent") return { status: "accepted", messageId: "m_dm" };
    if (verb === "threads") return { threads: [{ name: "Nexus", members: ["coordinator"], lastAt: 1 }] };
    if (verb === "channel_roster") return { members: [{ name: "coordinator", kind: "agent" }] };
    if (verb === "post") return new Promise((resolve) => posts.push({ args, resolve }));
    if (verb === "thread_history_cached") {
      calls.cached += 1;
      return { entries: kept[String(args.expectedGatewayUrl)] ?? [] };
    }
    if (verb === "thread_history" && args.keep) {
      calls.sync.push(args);
      const gateway = String(args.expectedGatewayUrl);
      const all = upstream[gateway] ?? [];
      const anchor = args.anchor as { messageId: string; when: number } | undefined;
      // As the backend: an anchor gone upstream answers the newest window.
      const anchored = anchor && all.some((e) => e.messageId === anchor.messageId);
      const answer = anchor && anchored && !args.verify
        ? { gatewayUrl: gateway, mode: "append", entries: all.filter((e) => e.when > anchor.when) }
        : { gatewayUrl: gateway, mode: "replace", entries: all };
      if (backend.holdSync) return new Promise((resolve) => held.push(() => resolve(answer)));
      return answer;
    }
    if (verb === "thread_history") {
      calls.whole += 1;
      return { entries: upstream[backend.gateway] ?? [] };
    }
    return {};
  });
  const ctx = {
    backend: { invoke },
    nav: { openSurface: vi.fn() },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  return { ui, backend, upstream, calls, held, posts, invoke };
}

// act() runs effects after its callback: the pane's 16 ms coalescing timer
// starts then, so the wait is a second act.
const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 60));
});
const push = async (ui: NexusUi, times = 1) => {
  await act(async () => {
    for (let i = 0; i < times; i += 1) ui.store.applyBusEvent({ kind: "message", thread: "Nexus" });
  });
  await settle();
};

describe("a channel kept by Lens", () => {
  it.each([true, false])("only authored block mentions notify, not the quoted source (%s)", async authored => {
    const { ui, posts, invoke } = harness({ upstream: { [A]: [msg("m_1", 1000, "- Check with @implementer")] } });
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    const composer = await screen.findByRole("textbox");
    fireEvent.click(await screen.findByRole("button", { name: /^Reply to item/ }));
    const input = screen.getByRole("textbox", { name: /^Your reply to/ });
    const answer = authored ? "@implementer ready" : "ready";
    fireEvent.change(input, { target: { value: answer } });
    if (authored) expect(input.getAttribute("data-mention-ink")).toBe("true");
    fireEvent.change(composer, { target: { value: "summary" } });
    await act(async () => fireEvent.keyDown(composer, { key: "Enter" }));
    expect(posts).toHaveLength(1);
    await act(async () => posts[0]!.resolve({ status: "accepted", messageId: "m_post" }));
    const dms = invoke.mock.calls.filter(([verb]) => verb === "dm_agent");
    expect(dms).toHaveLength(authored ? 1 : 0);
    if (authored) expect(dms[0]?.[1]).toMatchObject({ message: "@implementer ready\nsummary" });
  });
  it.each(["accepted", "unknown"])("mentions after a refused channel post and %s retry", async status => {
    const { ui, posts, invoke } = harness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await screen.findByText("first message");
    const composer = screen.getByRole("textbox");
    const text = "@Coordinator @implementer @Implementer please review";
    const dms = () => invoke.mock.calls.filter(([verb]) => verb === "dm_agent");
    fireEvent.change(composer, { target: { value: text } });
    await act(async () => fireEvent.keyDown(composer, { key: "Enter" }));
    await act(async () => posts[0]!.resolve({ status: "refused" }));
    expect(dms()).toHaveLength(0);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Retry" })));
    expect(posts[1]!.args.clientMessageId).toBe(posts[0]!.args.clientMessageId);
    expect(dms()).toHaveLength(0);
    await act(async () => posts[1]!.resolve(status === "accepted" ? { status, messageId: "m_post" } : { status }));
    expect(dms()).toHaveLength(status === "accepted" ? 1 : 0);
    if (status === "accepted") expect(dms()[0]?.[1]).toMatchObject({ agentId: "a_b", message: text, expectedGatewayUrl: A });
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("paints a send before the post answers and keeps the same row on push-before-ACK", async () => {
    const { ui, upstream, posts } = harness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await screen.findByText("first message");

    const text = "posted while the Gateway is still waiting";
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: text } });
    await act(async () => fireEvent.keyDown(composer, { key: "Enter" }));
    expect(posts).toHaveLength(1);
    const row = screen.getByText(text).closest<HTMLElement>(".lens-copilot__turn")!;
    expect(within(row).getByRole("status").textContent?.trim()).toBe("✓");
    expect(within(row).getByLabelText("Sent")).not.toBeNull();
    const paragraph = await waitFor(() => {
      const visible = screen.getByText(text);
      expect(visible.tagName).toBe("P");
      return visible;
    });
    const clientMessageId = posts[0].args.clientMessageId;
    expect(typeof clientMessageId).toBe("string");

    upstream[A] = [...upstream[A]!, {
      ...msg("m_canonical", 2000, text),
      fromSelf: true,
      clientMessageId: String(clientMessageId),
    }];
    await push(ui);
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(screen.getByText(text)).toBe(paragraph);
    expect(screen.getByText(text).closest(".lens-copilot__turn")).toBe(row);
    expect(within(row).getByRole("status").textContent).toBe("Delivered");

    await act(async () => posts[0].resolve({ messageId: "m_canonical" }));
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(screen.getByText(text).closest(".lens-copilot__turn")).toBe(row);
  });

  it("retries a proved refusal in the same row, but never retries an ambiguous outcome", async () => {
    const { ui, posts } = harness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await screen.findByText("first message");
    const text = "retry stays in this row";
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: text } });
    await act(async () => fireEvent.keyDown(composer, { key: "Enter" }));
    const row = screen.getByText(text).closest<HTMLElement>(".lens-copilot__turn")!;

    await act(async () => posts[0].resolve({ status: "refused", reason: "Channel temporarily unavailable" }));
    expect(within(row).getByRole("status").textContent).toContain("Failed");
    await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Retry" })));
    expect(posts).toHaveLength(2);
    expect(posts[1].args.clientMessageId).toBe(posts[0].args.clientMessageId);
    expect(screen.getByText(text).closest(".lens-copilot__turn")).toBe(row);

    await act(async () => posts[1].resolve({ status: "unknown" }));
    expect(within(row).getByRole("status").textContent).toContain("Unconfirmed");
    expect(within(row).queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("does not mistake identical incoming text for the outgoing delivery", async () => {
    const { ui, upstream, posts } = harness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await screen.findByText("first message");
    const text = "identical content";
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: text } });
    await act(async () => fireEvent.keyDown(composer, { key: "Enter" }));
    const outgoing = screen.getByText(text).closest<HTMLElement>(".lens-copilot__turn")!;
    upstream[A] = [...upstream[A]!, {
      ...msg("m_other_sender", 2000, text), fromSelf: false,
      clientMessageId: String(posts[0].args.clientMessageId),
    }];
    await push(ui);
    expect(screen.getAllByText(text)).toHaveLength(2);
    expect(within(outgoing).getByRole("status").textContent?.trim()).toBe("✓");
    expect(within(outgoing).getByLabelText("Sent")).not.toBeNull();
  });

  it("appends a pushed message without reloading the window or remounting shown rows", async () => {
    const { ui, upstream, calls } = harness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    // The row's Markdown renders lazily (a Suspense fallback first): wait for
    // its settled paragraph before taking the row and its content node.
    const settled = (text: string) => waitFor(() => {
      const node = screen.getByText(text);
      expect(node.tagName).toBe("P");
      return node;
    });
    const firstContent = await settled("first message");
    await settle();
    expect(screen.getByText("first message")).toBe(firstContent);
    const firstRow = firstContent.closest(".lens-copilot__turn");
    expect(firstRow).not.toBeNull();
    const readsAtOpen = calls.sync.length;
    upstream[A] = [...upstream[A]!, msg("m_2", 2000, "second message")];
    await push(ui);
    await settled("second message");
    // The row already shown is the same element, holding the same settled
    // content node: the message was appended, the row not remounted.
    const contentAfter = screen.getByText("first message");
    expect(contentAfter.closest(".lens-copilot__turn")).toBe(firstRow);
    expect(contentAfter).toBe(firstContent);
    expect(firstRow!.isConnected).toBe(true);
    // Only what is newer than the newest held message was asked for.
    expect(calls.sync.length).toBe(readsAtOpen + 1);
    expect(calls.sync.at(-1)).toMatchObject({ anchor: { messageId: "m_1", when: 1000 } });
    expect(calls.whole).toBe(0);
  });

  it("never reads the whole window while open, and one push burst is one request", async () => {
    const { ui, calls } = harness();
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await screen.findByText("first message");
    await settle();
    const before = calls.sync.length;
    await push(ui, 5);
    // The rest of the burst is published together while act waits, and drawn only when act ends:
    // the one read for it starts after that.
    await settle();
    expect(calls.sync.length).toBe(before + 1);
    for (let i = 0; i < 4; i += 1) await push(ui);
    expect(calls.sync.slice(before).every((call) => call.anchor && !call.verify)).toBe(true);
    expect(calls.whole).toBe(0);
  });

  it("shows the kept copy at once after a restart, before the Gateway answers", async () => {
    const { ui, backend, held } = harness({
      kept: { [A]: [msg("m_1", 1000, "first message")] },
      upstream: { [A]: [msg("m_1", 1000, "first message"), msg("m_2", 2000, "said while closed")] },
    });
    backend.holdSync = true;
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await screen.findByText("first message");
    expect(screen.queryByText("said while closed")).toBeNull();
    backend.holdSync = false;
    for (const release of held.splice(0)) release();
    await screen.findByText("said while closed");
  });

  it("never shows one Gateway's kept copy under another", async () => {
    const { ui, backend, calls } = harness({
      gateway: B,
      kept: { [A]: [msg("m_a", 1000, "kept on A")] },
    });
    backend.holdSync = true;
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await waitFor(() => expect(calls.cached).toBeGreaterThan(0));
    await act(async () => {});
    expect(screen.queryByText("kept on A")).toBeNull();
  });

  it("reconciles a message edited or removed upstream", async () => {
    const { ui, upstream } = harness({
      upstream: { [A]: [msg("m_1", 1000, "first message"), msg("m_2", 2000, "doomed message")] },
    });
    await ui.store.refresh();
    const Conversation = makeConversation(ui);
    render(<Conversation params={{ mode: "thread", target: "Nexus" }} active updateParams={() => {}} />);
    await screen.findByText("doomed message");
    // The anchor m_2 is gone upstream: the backend answers the newest window.
    upstream[A] = [msg("m_1", 1000, "first message (edited)")];
    await push(ui);
    await screen.findByText("first message (edited)");
    expect(screen.queryByText("doomed message")).toBeNull();
  });
});
