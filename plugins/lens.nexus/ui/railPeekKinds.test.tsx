// @vitest-environment jsdom
// hovering an agent in a rail (the Nexus rail, the Projects rail's
// Fleet rows) opens the DETAILS-ONLY peek: no transcript, no composer,
// no session observer. An @mention chip in chat text still opens the chat peek.
// Everywhere else an agent is named by the app (a channel message author, an
// owner chip) there is no hover peek at all: a name tooltip, the same click.
// Both live in the same reference scope, with the Nexus agent reference kind
// registered the way the plugin registers it.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReferenceScope, ReferenceText } from "@/ui/features/references/ReferenceLink";
import { registerScopedReferenceKind } from "@/ui/features/references/references";
import { resetAgentPeekDraftsForTests } from "@/ui/features/references/chips/agentPeekDrafts";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { HookRequestStore } from "./hookRequests";
import type { NexusMember } from "./model";
import type { NexusAgentPeekRuntime } from "./nexusAgentPeek";
import { createNexusReferenceOwners, NexusLoadedMessages } from "./nexusReferences";
import { NexusSessionStreamStore } from "./sessionStreamStore";
import type { NexusSnapshot } from "./store";
import type { NexusUi } from "./runtime";
import { makeRailSection } from "./components/RailSection";
import {
  NEXUS_AGENT_LINK_KIND,
  ProjectNexusIntegrationView,
  type ProjectNexusUi,
} from "./ProjectNexusIntegration";
import type { ProjectIntegrationRuntimeLink } from "./plugin-api";
import { ChannelMessageTurn } from "./channelMessage";
import { PersonChip } from "@/ui/features/references/chips/kindChips";

const GATEWAY = "http://127.0.0.1:4100";
/** Longer than either peek's open delay, so a late chat peek would show. */
const SETTLE_MS = 1200;

const PEEKED_AGENT: NexusMember = {
  name: "Checker",
  agentId: "a_checker",
  sessionId: "s_checker",
  agent: "codex",
  role: null,
  presence: "online",
  currentWork: null,
};

function setup() {
  const snapshot: NexusSnapshot = {
    status: { configured: true, connected: true, gatewayUrl: GATEWAY, writeAuthenticated: true },
    threads: [],
    members: [PEEKED_AGENT],
    runtimes: [],
    avatars: new Map(),
    conversationRevisions: {},
    errors: {},
    loading: false,
    sourceEpoch: 1,
    rosterEpoch: 1,
  };
  const store = {
    getSnapshot: () => snapshot,
    subscribe: () => () => {},
    refresh: vi.fn(async () => undefined),
  };
  const sessionStream = new NexusSessionStreamStore();
  const invoke = vi.fn(async () => ({ ok: true }));
  const hookRequests = new HookRequestStore({
    events: { on: vi.fn(() => Object.assign(() => {}, { ready: Promise.resolve() })) } as never,
    backend: { invoke } as never,
  });
  const retainSessionObserver = vi.fn(() => () => {});
  const bootstrapSession = vi.fn(async () => undefined);
  const peekRuntime: NexusAgentPeekRuntime = {
    store,
    sessionStream,
    hookRequests,
    identityName: () => "Supervisor",
    sessionLaneKey: (target, authority) =>
      authority ? `${GATEWAY}\n${authority.agentId}\n${authority.sessionId}` : target,
    sessionConversationRows: () => [],
    retainSessionObserver,
    bootstrapSession,
    send: vi.fn(async () => undefined),
    openAgentSession: vi.fn(),
  };
  const owners = createNexusReferenceOwners({
    store,
    messages: new NexusLoadedMessages(),
    agentPeek: peekRuntime,
  });
  const openAgent = vi.fn((_params: unknown) => true);
  const disposeKind = registerScopedReferenceKind({
    id: "lens.nexus/agent",
    grammar: { type: "sigil-name", sigil: "@" },
    provider: owners.agent,
    open: (params) => openAgent(params),
  });
  const railUi = {
    store,
    sessionStream,
    ctx: { storage: { get: (_k: string, fallback: unknown) => fallback, set: vi.fn() }, fail: vi.fn() },
    onArchiveChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
    openConversation: vi.fn(),
    openAgentSession: vi.fn(),
    openAgentSessionInRail: vi.fn(),
    renameAgent: vi.fn(),
    killAgent: vi.fn(),
    deleteAgent: vi.fn(),
  } as unknown as NexusUi;
  const projectUi: ProjectNexusUi = {
    store,
    conversationRows: async () => [],
    openAgentSession: vi.fn(),
    openAgentSessionInRail: vi.fn(),
    renameAgent: vi.fn(),
    killAgent: vi.fn(),
    deleteAgent: vi.fn(),
  };
  return {
    railUi,
    projectUi,
    retainSessionObserver,
    bootstrapSession,
    openAgent,
    dispose: () => {
      disposeKind();
      hookRequests.dispose();
    },
  };
}

let dispose: (() => void) | null = null;

beforeEach(() => {
  resetReferenceDataForTests();
  resetAgentPeekDraftsForTests();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(async () => {
  dispose?.();
  dispose = null;
  cleanup();
  vi.unstubAllGlobals();
  await act(async () => undefined);
});

function hover(el: HTMLElement) {
  fireEvent.pointerEnter(el, { pointerType: "mouse" });
  fireEvent.pointerMove(el, { pointerType: "mouse" });
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  });
}

function expectNoChatPeek(ctx: ReturnType<typeof setup>) {
  expect(document.querySelector(".lens-agent-peek")).toBeNull();
  expect(document.querySelector(".lens-peek")).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Message Checker" })).toBeNull();
  expect(screen.queryByRole("log")).toBeNull();
  expect(ctx.retainSessionObserver).not.toHaveBeenCalled();
  expect(ctx.bootstrapSession).not.toHaveBeenCalled();
}

describe("rail agent hover vs mention chip hover", () => {
  it("a Nexus rail agent row opens only the details peek", async () => {
    const ctx = setup();
    dispose = ctx.dispose;
    const Rail = makeRailSection(ctx.railUi);
    render(
      <ReferenceScope value={{ gateway: GATEWAY }}>
        <Rail />
      </ReferenceScope>,
    );

    hover(screen.getByRole("button", { name: /^Checker/ }));
    const details = await screen.findByRole("region", { name: "Checker details" }, { timeout: 2000 });
    expect(details.textContent).toContain("Checker");
    await settle();
    expect(screen.getByRole("region", { name: "Checker details" })).toBeTruthy();
    expectNoChatPeek(ctx);
  });

  it("a Projects rail Fleet agent row opens only the details peek", async () => {
    const ctx = setup();
    dispose = ctx.dispose;
    const link: ProjectIntegrationRuntimeLink = {
      id: "link-checker",
      project_id: "proj-1",
      kind: NEXUS_AGENT_LINK_KIND,
      source: GATEWAY,
      target_id: "a_checker",
      role: "member",
      created_at: 1,
      updated_at: 1,
      metadata: { label: "Checker" },
      provider_id: "lens.nexus",
      integration_id: "nexus",
    };
    render(
      <ReferenceScope value={{ projectId: "proj-1" }}>
        <ProjectNexusIntegrationView
          mode="summary"
          projectId="proj-1"
          runtimeLinks={[link]}
          selectedId={null}
          onSelect={vi.fn()}
          ui={ctx.projectUi}
        />
      </ReferenceScope>,
    );

    hover(screen.getByRole("button", { name: /^Checker,/ }));
    await screen.findByRole("region", { name: "Checker details" }, { timeout: 2000 });
    await settle();
    expect(screen.getByRole("region", { name: "Checker details" })).toBeTruthy();
    expectNoChatPeek(ctx);
  });

  it("an @mention chip in chat text still opens the chat peek", async () => {
    const ctx = setup();
    dispose = ctx.dispose;
    render(
      <ReferenceScope value={{ gateway: GATEWAY }}>
        <ReferenceText text="Ping @Checker" />
      </ReferenceScope>,
    );

    hover(screen.getByRole("button", { name: /@Checker/ }));
    const dialog = await screen.findByRole("dialog", {}, { timeout: 2000 });
    await waitFor(() => expect(dialog.querySelector(".lens-agent-peek")).toBeTruthy());
    expect(await within(dialog).findByRole("textbox", { name: "Message Checker" })).toBeTruthy();
    expect(ctx.retainSessionObserver).toHaveBeenCalledWith("Checker", "s_checker", {
      gatewayUrl: GATEWAY,
      agentId: "a_checker",
      sessionId: "s_checker",
    });
    expect(screen.queryByRole("region", { name: "Checker details" })).toBeNull();
  });

  it("a channel message author shows no peek on hover, its name as the tooltip, and its click still opens the lane", async () => {
    const ctx = setup();
    dispose = ctx.dispose;
    render(
      <ReferenceScope value={{ gateway: GATEWAY }}>
        <ChannelMessageTurn
          content="deploying"
          role="assistant"
          metadata={{
            author: { id: "s_checker", name: "Checker", kind: "agent", harness: "codex", presence: "online", sessionId: "s_checker" },
            nexus: { mode: "thread", target: "core-leads", messageId: "m_1" },
          }}
        />
      </ReferenceScope>,
    );
    const author = screen.getByRole("button", { name: "Open Checker’s lane" });
    expect(author.getAttribute("title")).toBe("Checker");
    hover(author);
    await settle();
    expectNoChatPeek(ctx);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("region", { name: "Checker details" })).toBeNull();
    fireEvent.click(author);
    expect(ctx.openAgent).toHaveBeenCalledTimes(1);
  });

  it("an owner chip (a ticket or decision peek's PersonChip) shows no peek on hover, its name as the tooltip, and keeps its click", async () => {
    const ctx = setup();
    dispose = ctx.dispose;
    render(
      <ReferenceScope value={{ gateway: GATEWAY }}>
        <PersonChip name="Checker" />
      </ReferenceScope>,
    );
    const chip = screen.getByRole("button", { name: /Checker/ });
    expect(chip.getAttribute("title")).toBe("Checker");
    hover(chip);
    await settle();
    expectNoChatPeek(ctx);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(chip);
    expect(ctx.openAgent).toHaveBeenCalledTimes(1);
  });

  it("an unknown agent's chip has its card too: it says whose name it is", async () => {
    const ctx = setup();
    dispose = ctx.dispose;
    render(
      <ReferenceScope value={{ gateway: GATEWAY }}>
        <PersonChip name="Questioner" />
      </ReferenceScope>,
    );
    const chip = screen.getByText("Questioner").closest("[title]") as HTMLElement;
    expect(chip.getAttribute("title")).toBe("Questioner");
    hover(chip);
    await settle();
    const card = await screen.findByRole("tooltip", { name: "Questioner preview" });
    expect(card.textContent).toContain("Questioner");
    expect(within(card).queryByRole("button", { name: /Open/ })).toBeNull();
  });
});
