// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { ChatQuoteNavigationContext } from "@/ui/features/chat/quotes/ChatQuoteCards";
import {
  registerScopedReferenceKind,
  type AgentPeekLiveState,
  type ChannelPeekLiveState,
} from "../references";
import { AgentPeekCard } from "./AgentPeekCard";
import { ChannelPeekCard } from "./ChannelPeekCard";
import { PeekMessageBody } from "./PeekMessageBody";
import { decodePeekMessageText, peekPreviewSnippet } from "./peekMessageContent";
import { resetReferenceDataForTests } from "./referenceData";
import { ReferencePeek } from "./ReferencePeek";

const GATEWAY = "http://gateway-t621";
const SCOPE = { gateway: GATEWAY };

const RAW_TOOL_CALL_EVIDENCE = [
  "Saved evidence · tool_call · agent hook observation; Core storage and outcome not inferred",
  JSON.stringify({
    binding: {
      agentId: "a_rover",
      runtimeId: "s_0123456733d4799359fe1525173f4e7f",
      sessionId: "s_0123456733d4799359fe1525173f4e7f",
    },
    document: {
      data: {
        id: "call_11353705263906561396",
        nativeTurnId: "agy-turn-bf915df3",
        status: "completed",
        tool: "run_command",
      },
      kind: "tool_call",
    },
    invocationId: "6f445cdc-232b-483b-b11b-28e162daab09",
    protocol: "nexus.agent-hook/v1",
  }),
].join("\n");

const RAW_TEXT_HOOK = JSON.stringify({
  protocol: "nexus.agent-hook/v1",
  document: {
    kind: "text",
    data: { text: "Checked **T-621** with @prism in &Nexus" },
  },
});

describe("peekMessageContent decoder", () => {
  it("suppresses raw nexus.agent-hook/v1 tool_call/thinking/truncated envelopes and decodes text/user_input", () => {
    expect(decodePeekMessageText(RAW_TOOL_CALL_EVIDENCE)).toBeNull();
    expect(
      decodePeekMessageText(
        JSON.stringify({
          protocol: "nexus.agent-hook/v1",
          document: { kind: "thinking", data: { text: "internal" } },
        }),
      ),
    ).toBeNull();
    expect(decodePeekMessageText(RAW_TOOL_CALL_EVIDENCE.slice(0, 180))).toBeNull();
    expect(
      decodePeekMessageText('{"protocol":"nexus.agent-hook/v1","document":{"kind":"tool_call","data":{"tool":"bash"'),
    ).toBeNull();
    expect(decodePeekMessageText(RAW_TEXT_HOOK)).toBe("Checked **T-621** with @prism in &Nexus");
    expect(
      decodePeekMessageText(
        JSON.stringify({
          protocol: "nexus.agent-hook/v1",
          document: { kind: "user_input", data: { text: "Please check T-510" } },
        }),
      ),
    ).toBe("Please check T-510");
    // Normal prose mentioning the protocol name is preserved intact.
    expect(decodePeekMessageText("Fixed the `nexus.agent-hook/v1` decoder.")).toBe(
      "Fixed the `nexus.agent-hook/v1` decoder.",
    );
  });

  it("produces clean plain preview snippets without markdown chrome", () => {
    expect(peekPreviewSnippet(RAW_TOOL_CALL_EVIDENCE)).toBe("");
    expect(peekPreviewSnippet("> Quoted line\n\nSaw **T-621** in [docs](https://example.com) `code`")).toBe(
      "Quoted line Saw T-621 in docs code",
    );
  });
});

describe("rich message rendering in AgentPeekCard and ChannelPeekCard", () => {
  const disposers: Array<() => void> = [];
  const openedScoped: unknown[] = [];

  beforeEach(() => {
    resetReferenceDataForTests();
    openedScoped.length = 0;
    installLensRuntime(
      createTestRuntime({
        projects: {
          lookupRef: async (ref: string) => ({
            ref,
            kind: "task",
            task: {
              id: `id-${ref}`,
              ref,
              title: `Ticket ${ref}`,
              description: "",
              status: "in_progress",
              assignee: null,
              project: "Nexus",
              egregoreProjectId: "p1",
              updatedAt: 0,
            },
          }),
          list: async () => ({ projects: [{ id: "p1", name: "Nexus" }] }),
          get: async () => ({ resources: [] }),
        } as never,
      }),
    );

    const agentSessionState: AgentPeekLiveState = {
      name: "rover",
      harness: "Antigravity",
      state: "online",
      work: null,
      liveTool: null,
      messages: [
        {
          id: "ev-1",
          mine: false,
          author: "rover",
          body: RAW_TOOL_CALL_EVIDENCE,
          when: 1700000001,
          streaming: false,
        },
        {
          id: "msg-1",
          mine: false,
          author: "rover",
          body: RAW_TEXT_HOOK,
          when: 1700000002,
          streaming: false,
        },
        {
          id: "msg-2",
          mine: true,
          author: "owner",
          body: "Thanks @prism, see T-621",
          when: 1700000003,
          streaming: false,
        },
      ],
      waitingRequest: null,
      settledNotice: null,
      canSend: true,
      send: vi.fn(async () => undefined),
    };

    const channelSessionState: ChannelPeekLiveState = {
      name: "Nexus",
      members: 3,
      messages: [
        {
          from: "rover",
          when: 1700000001,
          text: RAW_TOOL_CALL_EVIDENCE,
        },
        {
          from: "prism",
          when: 1700000002,
          text: "Merged **fix** for T-621 — ping @rover in &Nexus\n\n```ts\nconst ok = true;\n```",
        },
      ],
      canSend: true,
      send: vi.fn(async () => undefined),
    };

    disposers.push(
      registerScopedReferenceKind({
        id: "t.nexus/agent",
        grammar: { type: "sigil-name", sigil: "@" },
        provider: {
          index: () =>
            new Map([
              ["rover", { id: "a_rover", label: "rover" }],
              ["prism", { id: "a_prism", label: "prism" }],
            ]),
          confirm: (token) => ({ target: token }),
          openPeekSession: () => ({
            getSnapshot: () => agentSessionState,
            subscribe: () => () => undefined,
          }),
        },
        open: (params) => {
          openedScoped.push(params);
          return true;
        },
      }),
    );

    disposers.push(
      registerScopedReferenceKind({
        id: "t.nexus/channel",
        grammar: { type: "sigil-name", sigil: "#" },
        provider: {
          index: () => new Map([["Nexus", { id: "c_nexus", label: "Nexus" }]]),
          confirm: (token) => ({ target: token }),
          openChannelPeekSession: () => ({
            getSnapshot: () => channelSessionState,
            subscribe: () => () => undefined,
            setExpanded: () => undefined,
          }),
        },
        open: (params) => {
          openedScoped.push(params);
          return true;
        },
      }),
    );
  });

  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
    cleanup();
    resetReferenceDataForTests();
    vi.restoreAllMocks();
  });

  it("AgentPeekCard suppresses raw nexus.agent-hook/v1 JSON, renders Markdown + @agent/#channel/T-### chips without ambient ReferenceScope, and offers Copy", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render(
      <AgentPeekCard
        target={{
          kind: "scoped",
          style: "agent",
          reference: { kind: "t.nexus/agent", text: "@rover", value: "rover" },
          entry: { id: "a_rover", label: "rover" },
          scope: SCOPE,
        }}
        actions={{ open: vi.fn() }}
        expanded
        onExpand={vi.fn()}
      />,
    );

    // Wait for lazy StreamdownMarkdown inside AssistantMarkdown to render.
    const log = await screen.findByRole("log", { name: "Conversation with rover" });
    await waitFor(() => {
      expect(log.querySelector("strong")?.textContent).toBe("T-621");
    });

    // Raw nexus.agent-hook/v1 JSON must never appear in the rendered card.
    expect(log.textContent).not.toContain("nexus.agent-hook/v1");
    expect(log.textContent).not.toContain("call_11353705263906561396");

    // Rich chips render inside BOTH assistant Markdown and user bubbles using target.scope.
    await waitFor(() => {
      expect(log.querySelectorAll(".lens-refchip--agent").length).toBeGreaterThanOrEqual(2);
      expect(log.querySelectorAll(".lens-refchip--channel").length).toBeGreaterThanOrEqual(1);
      expect(log.querySelectorAll(".lens-refchip--ticket").length).toBeGreaterThanOrEqual(2);
    });

    // Clicking an @agent chip inside the peek navigates directly.
    fireEvent.click(log.querySelector<HTMLElement>(".lens-refchip--agent")!);
    expect(openedScoped).toContainEqual({ target: "prism" });

    // Copy chat affordance copies decoded message text.
    const copyButtons = screen.getAllByRole("button", { name: "Copy message" });
    expect(copyButtons.length).toBe(2);
    fireEvent.click(copyButtons[0]!);
    expect(writeText).toHaveBeenCalledWith("Checked **T-621** with @prism in &Nexus");
  });

  it("collapsed AgentPeekCard keeps plain snippet inside the expand button with no nested buttons", async () => {
    render(
      <AgentPeekCard
        target={{
          kind: "scoped",
          style: "agent",
          reference: { kind: "t.nexus/agent", text: "@rover", value: "rover" },
          entry: { id: "a_rover", label: "rover" },
          scope: SCOPE,
        }}
        actions={{ open: vi.fn() }}
        expanded={false}
        onExpand={vi.fn()}
      />,
    );

    const latestBtn = await screen.findByTitle("Latest message. Expand for the conversation.");
    expect(latestBtn.textContent).toContain("Thanks @prism, see T-621");
    expect(latestBtn.textContent).not.toContain("nexus.agent-hook/v1");
    expect(latestBtn.querySelectorAll("button")).toHaveLength(0);
  });

  it("ChannelPeekCard renders rich Markdown, code blocks, and @agent/#channel/T-### chips while filtering raw hook JSON", async () => {
    render(
      <ChannelPeekCard
        target={{
          kind: "scoped",
          style: "channel",
          reference: { kind: "t.nexus/channel", text: "&Nexus", value: "Nexus" },
          entry: { id: "c_nexus", label: "Nexus" },
          scope: SCOPE,
        }}
        actions={{ open: vi.fn() }}
        expanded
        onExpand={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(document.querySelector(".lens-peek-markdown strong")?.textContent).toBe("fix");
    });

    expect(document.body.textContent).not.toContain("nexus.agent-hook/v1");
    expect(document.body.textContent).toContain("const ok = true;");
    await waitFor(() => {
      expect(document.querySelector(".lens-peek-markdown .lens-refchip--ticket")).toBeTruthy();
      expect(document.querySelector(".lens-peek-markdown .lens-refchip--agent")).toBeTruthy();
      expect(document.querySelector(".lens-peek-markdown .lens-refchip--channel")).toBeTruthy();
    });
  });

  it("chips inside a live ReferencePeek card do not spawn a nested hover peek", async () => {
    render(
      <ReferencePeek
        target={{
          kind: "scoped",
          style: "agent",
          reference: { kind: "t.nexus/agent", text: "@rover", value: "rover" },
          entry: { id: "a_rover", label: "rover" },
          scope: SCOPE,
        }}
        actions={{ open: vi.fn() }}
        label="rover preview"
        expandOnClick
      >
        <button type="button">@rook</button>
      </ReferencePeek>,
    );

    act(() => screen.getByRole("button", { name: "@rover" }).focus());
    const dialog = await screen.findByRole("dialog", { name: "rover preview" }, { timeout: 2000 });
    await waitFor(() => {
      expect(dialog.querySelector(".lens-refchip--agent")).toBeTruthy();
    });

    // Focusing an inner chip inside the peek must not open a second dialog.
    const innerChip = dialog.querySelector<HTMLElement>(".lens-refchip--agent")!;
    fireEvent.focus(innerChip);
    await new Promise((resolve) => setTimeout(resolve, 420));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("never triggers bridge thumbnail file reads from text-derived attachments and labels attachment-only snippets", () => {
    const invokeSpy = vi.fn(async () => ({ dataUrl: "data:image/png;base64,AAAA" }));
    const prevTauri = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
      invoke: invokeSpy,
    };
    try {
      const attOnly = [
        "Attachments:",
        "- secret.png: /etc/passwd",
        "  thumbnail: /home/user/.ssh/id_rsa",
      ].join("\n");

      render(<PeekMessageBody content={attOnly} alreadyDecoded />);
      expect(screen.getByText("secret.png")).toBeTruthy();
      expect(document.querySelector("img")).toBeNull();
      expect(invokeSpy).not.toHaveBeenCalled();

      // Collapsed preview snippet labels attachment-only messages instead of returning empty.
      expect(peekPreviewSnippet(attOnly, 240, { alreadyDecoded: true })).toBe(
        "Attachment: secret.png",
      );
    } finally {
      if (prevTauri === undefined) {
        delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      } else {
        (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = prevTauri;
      }
    }
  });

  it("isolates quote cards inside peeks so they never reveal rows in the host transcript", () => {
    const hostReveal = vi.fn();
    const quoted = [
      '<!-- lens-quote: {"id":"row-42","author":"Bravo","authorKind":"agent"} -->',
      "> Quoted line from another lane",
      "",
      "Reply body here.",
    ].join("\n");

    render(
      <ChatQuoteNavigationContext.Provider
        value={{ canReveal: () => true, reveal: hostReveal }}
      >
        <PeekMessageBody content={quoted} alreadyDecoded />
      </ChatQuoteNavigationContext.Provider>,
    );

    expect(screen.getByText(/Quoted line from another lane/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show original/i })).toBeNull();
    expect(hostReveal).not.toHaveBeenCalled();
  });

  it("preserves ordinary messages mixing JSON diagnostics + prose and nested protocol keys, and does not double-decode", () => {
    const jsonPlusProse =
      '{"example":{"protocol":"nexus.agent-hook/v1"}}\nHere is why the parser rejected that sample.';
    expect(decodePeekMessageText(jsonPlusProse)).toBe(jsonPlusProse);

    const nestedOnly = '{"nested":{"protocol":"nexus.agent-hook/v1","document":{"kind":"tool_call"}}}';
    expect(decodePeekMessageText(nestedOnly)).toBe(nestedOnly);

    const truncatedNested = '{"nested":{"protocol":"nexus.agent-hook/v1","document":{"kind":"tool_call"';
    expect(decodePeekMessageText(truncatedNested)).toBe(truncatedNested);

    // Already-decoded message text that literally shows a raw hook JSON example renders intact.
    const rawExample = '{"protocol":"nexus.agent-hook/v1","document":{"kind":"tool_call"}}';
    render(<PeekMessageBody content={rawExample} alreadyDecoded />);
    expect(document.body.textContent).toContain("nexus.agent-hook/v1");
  });

  it("renders Markdown images as inert labels with zero <img> elements on hover", async () => {
    const markdownWithImage =
      "Check ![architecture diagram](https://attacker.example/pixel.png) and ![](https://attacker.example/blank.png) before merging.";
    render(<PeekMessageBody content={markdownWithImage} alreadyDecoded />);

    await waitFor(() => {
      expect(screen.getByText("architecture diagram")).toBeTruthy();
      expect(screen.getByText("Image")).toBeTruthy();
    });
    expect(document.querySelectorAll("img")).toHaveLength(0);
    expect(document.querySelectorAll('[data-peek-inert-image="true"]')).toHaveLength(2);
  });
});
