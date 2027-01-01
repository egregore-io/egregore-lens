// @vitest-environment jsdom
// Agent peek — (1) pin/unpin so it stays open, (2) no duplicated last message,
// (3) clearer status line ("Quiet" instead of "Not on anything the app knows of"),
// (4) Operator's sent message stays in order above the reply without clientMessageId duplication.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReferenceScope, ReferenceText } from "@/ui/features/references/ReferenceLink";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import {
  registerScopedReferenceKind,
  type AgentPeekLiveState,
  type AgentPeekSession,
} from "@/ui/features/references/references";
import { createNexusAgentPeekSession, type NexusAgentPeekRuntime } from "./nexusAgentPeek";
import type { NexusMember } from "./model";

const cleanups: Array<() => void> = [];
const GATEWAY = { gateway: "http://127.0.0.1:4100" };
const AUTHORITY = {
  gatewayUrl: "http://127.0.0.1:4100",
  agentId: "a_s_drafter",
  sessionId: "s_drafter",
};

beforeEach(() => {
  resetReferenceDataForTests();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  for (const fn of cleanups.splice(0)) fn();
  resetReferenceDataForTests();
  vi.unstubAllGlobals();
});

function makeMember(overrides: Partial<NexusMember> = {}): NexusMember {
  return {
    agentId: "a_s_drafter",
    sessionId: "s_drafter",
    name: "Drafter",
    agent: "claude",
    role: "agent",
    presence: "online",
    currentWork: null,
    ...overrides,
  };
}

function makePeekRuntime(options: {
  member?: NexusMember;
  rows: Array<{
    key: string;
    messageId?: string | null;
    clientMessageId?: string | null;
    author: string;
    authorKind?: "human" | "agent" | "evidence";
    mine: boolean;
    body: string;
    when: number;
    tool?: unknown;
    channel?: "reasoning" | "compaction" | "command" | null;
    evidence?: unknown;
  }>;
  pendingMessages?: Array<{
    id: string;
    commandId?: string;
    clientMessageId?: string;
    content: string;
    state: "saving" | "queued" | "claimed" | "started" | "completed" | "failed" | "cancelled";
    timestamp: number;
  }>;
}): { runtime: NexusAgentPeekRuntime; member: NexusMember } {
  const member = options.member ?? makeMember();
  const status = { configured: true, connected: true, gatewayUrl: AUTHORITY.gatewayUrl };
  const runtime = {
    store: {
      getSnapshot: () => ({
        status,
        members: [member],
        runtimes: [],
        threads: [],
        avatars: new Map(),
        conversationRevisions: {},
        errors: {},
        loading: false,
      }),
      subscribe: () => () => {},
    },
    sessionStream: {
      getSnapshot: () => ({
        rows: new Map(),
        queueCommands: new Map(),
        turnActive: false,
      }),
      subscribe: () => () => {},
    },
    hookRequests: {
      getSnapshot: () => [],
      forLane: () => [],
      subscribe: () => () => {},
      answer: async () => {},
    },
    identityName: () => "Supervisor",
    sessionLaneKey: (name: string) => `lane:${name}`,
    sessionConversationRows: () => options.rows,
    queueProjection: () => ({ messages: options.pendingMessages ?? [] }),
    ensureSessionLoaded: () => {},
    send: async () => {},
    openSession: () => {},
  } as unknown as NexusAgentPeekRuntime;
  return { runtime, member };
}

function registerFakeAgentKind(liveState: AgentPeekLiveState) {
  const fakeSession: AgentPeekSession = {
    getSnapshot: () => liveState,
    subscribe: () => () => {},
  };
  cleanups.push(
    registerScopedReferenceKind({
      id: "test.peek/agent",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) =>
          scope.gateway === GATEWAY.gateway
            ? new Map([[liveState.name, { id: "g\na_s_drafter\ns_drafter", label: liveState.name }]])
            : null,
        confirm: (token) => ({ target: token }),
        openPeekSession: () => fakeSession,
      },
      open: () => true,
    }),
  );
}

describe("Agent peek pin, deduplication, status line, and message ordering", () => {
  it("pins the agent peek open across outside clicks and unpins back to normal hover dismissal", async () => {
    registerFakeAgentKind({
      name: "Drafter",
      harness: "claude",
      state: "online",
      work: "T-58",
      liveTool: null,
      messages: [],
      canSend: true,
      send: async () => {},
      openMain: () => {},
    });

    render(
      <ReferenceScope value={GATEWAY}>
        <div data-testid="outside-area">Outside</div>
        <ReferenceText text="@Drafter" />
      </ReferenceScope>,
    );

    const chip = await screen.findByRole("button", { name: /@Drafter/i });
    await act(async () => {
      fireEvent.pointerEnter(chip, { pointerType: "mouse" });
      fireEvent.focus(chip);
    });
    const dialog = await screen.findByRole("dialog", { name: /Drafter/i });
    const pinButton = await screen.findByRole("button", { name: /Pin peek/i });
    expect(pinButton.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(pinButton);
    const unpinButton = await screen.findByRole("button", { name: /Unpin peek/i });
    expect(unpinButton.getAttribute("aria-pressed")).toBe("true");
    expect(dialog.getAttribute("data-pinned")).toBe("true");

    // Outside click must NOT dismiss while pinned.
    fireEvent.pointerDown(screen.getByTestId("outside-area"));
    expect(screen.getByRole("dialog", { name: /Drafter/i })).toBeTruthy();

    // Unpinning restores normal dismiss-on-outside-click behavior.
    fireEvent.click(unpinButton);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Pin peek/i }).getAttribute("aria-pressed")).toBe("false");
    });
    fireEvent.pointerDown(screen.getByTestId("outside-area"));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Drafter/i })).toBeNull();
    });
  });

  it("deduplicates a repeated last assistant message in the agent peek", () => {
    const { runtime, member } = makePeekRuntime({
      rows: [
        {
          key: "saved-1",
          messageId: "m-1",
          author: "Drafter",
          mine: false,
          body: "Done with the build check.",
          when: 1765200240000,
        },
        {
          key: "live-1",
          messageId: "m-1",
          author: "Drafter",
          mine: false,
          body: "Done with the build check.",
          when: 1765200240000,
        },
      ],
    });
    const session = createNexusAgentPeekSession(runtime, member.name, AUTHORITY, () => member);
    const messages = session.getSnapshot()?.messages ?? [];
    expect(messages.map((m) => m.body)).toEqual(["Done with the build check."]);
  });

  it("keeps two distinct assistant deliveries with the same text within a minute", () => {
    const { runtime, member } = makePeekRuntime({
      rows: [
        {
          key: "saved-first-status",
          messageId: "m-first-status",
          author: "Drafter",
          mine: false,
          body: "Still waiting for the build.",
          when: 1765200240000,
        },
        {
          key: "saved-second-status",
          messageId: "m-second-status",
          author: "Drafter",
          mine: false,
          body: "Still waiting for the build.",
          when: 1765200270000,
        },
      ],
    });
    const session = createNexusAgentPeekSession(runtime, member.name, AUTHORITY, () => member);
    expect(session.getSnapshot()?.messages.map((m) => m.id)).toEqual([
      "saved-first-status",
      "saved-second-status",
    ]);
  });

  it("shows 'Quiet' instead of 'Not on anything the app knows of' when agent has no current work", async () => {
    registerFakeAgentKind({
      name: "Drafter",
      harness: "claude",
      state: "online",
      work: null,
      liveTool: null,
      messages: [],
      canSend: true,
      send: async () => {},
      openMain: () => {},
    });

    render(
      <ReferenceScope value={GATEWAY}>
        <ReferenceText text="@Drafter" />
      </ReferenceScope>,
    );

    const chip = await screen.findByRole("button", { name: /@Drafter/i });
    await act(async () => {
      fireEvent.pointerEnter(chip, { pointerType: "mouse" });
      fireEvent.focus(chip);
    });
    await screen.findByRole("dialog", { name: /Drafter/i });
    expect(await screen.findByText("Quiet")).toBeTruthy();
    expect(screen.queryByText(/Not on anything the app knows of/i)).toBeNull();
  });

  it("keeps the operator's sent message in send-time order above the agent reply and never duplicates by clientMessageId", () => {
    // Case A: transcript already has Operator's message (by clientMessageId) before the agent's reply,
    // and queueProjection still holds that pending command.
    const { runtime: runtimeA, member: memberA } = makePeekRuntime({
      rows: [
        {
          key: "saved-supervisor-1",
          messageId: null,
          clientMessageId: "cm-supervisor-1",
          author: "Supervisor",
          mine: true,
          body: "check this",
          when: 1765200001000,
        },
        {
          key: "saved-drafter-1",
          messageId: "m-drafter-1",
          author: "Drafter",
          mine: false,
          body: "looking now",
          when: 1765200002000,
        },
      ],
      pendingMessages: [
        {
          id: "cmd-1",
          commandId: "cmd-1",
          clientMessageId: "cm-supervisor-1",
          content: "check this",
          state: "queued",
          timestamp: 1765200001000,
        },
      ],
    });
    const sessionA = createNexusAgentPeekSession(runtimeA, memberA.name, AUTHORITY, () => memberA);
    expect((sessionA.getSnapshot()?.messages ?? []).map((m) => m.body)).toEqual([
      "check this",
      "looking now",
    ]);

    // Case B: Operator's pending message is not yet in transcript rows, while the agent's newer reply already is.
    const { runtime: runtimeB, member: memberB } = makePeekRuntime({
      rows: [
        {
          key: "saved-drafter-2",
          messageId: "m-drafter-2",
          author: "Drafter",
          mine: false,
          body: "on it",
          when: 1765200010000,
        },
      ],
      pendingMessages: [
        {
          id: "cmd-2",
          commandId: "cmd-2",
          clientMessageId: "cm-supervisor-2",
          content: "please check",
          state: "queued",
          timestamp: 1765200005000,
        },
      ],
    });
    const sessionB = createNexusAgentPeekSession(runtimeB, memberB.name, AUTHORITY, () => memberB);
    expect((sessionB.getSnapshot()?.messages ?? []).map((m) => m.body)).toEqual([
      "please check",
      "on it",
    ]);
  });
});
