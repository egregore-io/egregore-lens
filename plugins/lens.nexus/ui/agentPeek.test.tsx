// @vitest-environment jsdom
// T-958: Agent peek — (1) pin/unpin so it stays open, (2) no duplicated last message,
// (3) clearer status line ("Idle" instead of "Not on anything the app knows of"),
// (4) Owner's sent message stays in order above the reply without clientMessageId duplication.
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
  agentId: "a_s_timber",
  sessionId: "s_timber",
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
    agentId: "a_s_timber",
    sessionId: "s_timber",
    name: "Timber",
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
    identityName: () => "Owner",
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
      id: "test.t958/agent",
      grammar: { type: "sigil-name", sigil: "@" },
      provider: {
        index: (scope) =>
          scope.gateway === GATEWAY.gateway
            ? new Map([[liveState.name, { id: "g\na_s_timber\ns_timber", label: liveState.name }]])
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
      name: "Timber",
      harness: "claude",
      state: "online",
      work: "T-958",
      liveTool: null,
      messages: [],
      canSend: true,
      send: async () => {},
      openMain: () => {},
    });

    render(
      <ReferenceScope value={GATEWAY}>
        <div data-testid="outside-area">Outside</div>
        <ReferenceText text="@Timber" />
      </ReferenceScope>,
    );

    const chip = await screen.findByRole("button", { name: /@Theo/i });
    await act(async () => {
      fireEvent.pointerEnter(chip, { pointerType: "mouse" });
      fireEvent.focus(chip);
    });
    const dialog = await screen.findByRole("dialog", { name: /Theo/i });
    const pinButton = await screen.findByRole("button", { name: /Pin peek/i });
    expect(pinButton.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(pinButton);
    const unpinButton = await screen.findByRole("button", { name: /Unpin peek/i });
    expect(unpinButton.getAttribute("aria-pressed")).toBe("true");
    expect(dialog.getAttribute("data-pinned")).toBe("true");

    // Outside click must NOT dismiss while pinned.
    fireEvent.pointerDown(screen.getByTestId("outside-area"));
    expect(screen.getByRole("dialog", { name: /Theo/i })).toBeTruthy();

    // Unpinning restores normal dismiss-on-outside-click behavior.
    fireEvent.click(unpinButton);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Pin peek/i }).getAttribute("aria-pressed")).toBe("false");
    });
    fireEvent.pointerDown(screen.getByTestId("outside-area"));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: /Theo/i })).toBeNull();
    });
  });

  it("deduplicates a repeated last assistant message in the agent peek", () => {
    const { runtime, member } = makePeekRuntime({
      rows: [
        {
          key: "saved-1",
          messageId: "m-1",
          author: "Timber",
          mine: false,
          body: "Done with the build check.",
          when: 1765200240000,
        },
        {
          key: "live-1",
          messageId: "m-1",
          author: "Timber",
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
          author: "Timber",
          mine: false,
          body: "Still waiting for the build.",
          when: 1765200240000,
        },
        {
          key: "saved-second-status",
          messageId: "m-second-status",
          author: "Timber",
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

  it("shows 'Idle' instead of 'Not on anything the app knows of' when agent has no current work", async () => {
    registerFakeAgentKind({
      name: "Timber",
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
        <ReferenceText text="@Timber" />
      </ReferenceScope>,
    );

    const chip = await screen.findByRole("button", { name: /@Theo/i });
    await act(async () => {
      fireEvent.pointerEnter(chip, { pointerType: "mouse" });
      fireEvent.focus(chip);
    });
    await screen.findByRole("dialog", { name: /Theo/i });
    expect(await screen.findByText("Idle")).toBeTruthy();
    expect(screen.queryByText(/Not on anything the app knows of/i)).toBeNull();
  });

  it("keeps the operator's sent message in send-time order above the agent reply and never duplicates by clientMessageId", () => {
    // Case A: transcript already has Owner's message (by clientMessageId) before Timber's reply,
    // and queueProjection still holds that pending command.
    const { runtime: runtimeA, member: memberA } = makePeekRuntime({
      rows: [
        {
          key: "saved-owner-1",
          messageId: null,
          clientMessageId: "cm-owner-1",
          author: "Owner",
          mine: true,
          body: "check this",
          when: 1765200001000,
        },
        {
          key: "saved-timber-1",
          messageId: "m-timber-1",
          author: "Timber",
          mine: false,
          body: "looking now",
          when: 1765200002000,
        },
      ],
      pendingMessages: [
        {
          id: "cmd-1",
          commandId: "cmd-1",
          clientMessageId: "cm-owner-1",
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

    // Case B: Owner's pending message is not yet in transcript rows, while Timber's newer reply already is.
    const { runtime: runtimeB, member: memberB } = makePeekRuntime({
      rows: [
        {
          key: "saved-timber-2",
          messageId: "m-timber-2",
          author: "Timber",
          mine: false,
          body: "on it",
          when: 1765200010000,
        },
      ],
      pendingMessages: [
        {
          id: "cmd-2",
          commandId: "cmd-2",
          clientMessageId: "cm-owner-2",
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
