// @vitest-environment jsdom
// An agent's chat opened from a project as its own right-panel tab: one
// exact identity (Gateway + agent + session) for binding and params, tuple
// agreement on open and restore, live retitle without identity change, and
// the tab-inspect gesture scoped to the exact tab.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import {
  copyBoundedChatBinding,
  PROJECT_SIDE_BINDING_MAX_BYTES,
} from "@/plugin/projectIntegrationSideOpen";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { makeSideChat } from "./components/Conversation";
import {
  classifySideChatBinding,
  exactAgentParamsAgree,
  exactAgentSideChatBinding,
  exactAgentSideChatTarget,
  normalizeNexusChatBindingTarget,
} from "./exactAgentSideChat";
import { NexusUi } from "./runtime";
import type { ChatPaneBinding, PluginContext } from "./plugin-api";
import { NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn } from "./recordingEvidence";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const GATEWAY = "http://127.0.0.1:7777";
const ADA = { gatewayUrl: GATEWAY, agentId: "a_ada", sessionId: "s_1" };
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  disposers.push(registerChatRowRenderer(NEXUS_RECORDING_EVIDENCE_KIND, RecordingEvidenceTurn));
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.unstubAllGlobals();
});

type Member = { name: string; agentId: string; sessionId: string; agent: string; presence: string };

async function harness(members: Member[] = [
  { name: "ada", agentId: "a_ada", sessionId: "s_1", agent: "claude", presence: "online" },
], gatewayUrl = GATEWAY) {
  const roster = { members };
  const invoke = vi.fn(async (verb: string, _args?: Record<string, unknown>) => {
    if (verb === "status") {
      return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl, recordingMode: "gateway" };
    }
    if (verb === "members") return roster;
    if (verb === "threads") return { threads: [] };
    if (verb === "observe_tail") return { events: [], turnActive: false };
    if (verb === "session_transcript") return { events: [], recording_warning: null };
    return {};
  });
  const ctx = {
    backend: { invoke },
    events: { on: () => () => {} },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  return { ui, invoke, roster };
}

function sessionReads(invoke: ReturnType<typeof vi.fn>) {
  return invoke.mock.calls
    .filter(([verb]) => verb === "session_transcript" || verb === "observe_tail")
    .map(([, args]) => args as Record<string, unknown>);
}

describe("exact agent side chat: identity", () => {
  it("builds one identity: a name-free binding, the same tuple in params, the name only for display", () => {
    const target = exactAgentSideChatTarget(ADA, "ada", "project-7");
    expect(target).toEqual({
      extensionId: "lens.nexus",
      surfaceId: "nexus-side-chat",
      params: { mode: "session", target: "ada", ...ADA, projectId: "project-7" },
      title: "ada",
      chatBinding: {
        resolverId: "lens.nexus.conversation",
        target: { mode: "session", ...ADA },
        bindingRef: { subject: { kind: "lens.plugins.nexus.agent", id: "a_ada", label: "ada" }, title: "ada" },
      },
    });
    // A rename changes no identity field.
    expect(exactAgentSideChatBinding(ADA, "ada-2").target).toEqual(target.chatBinding!.target);
    expect(exactAgentParamsAgree(ADA, target.params)).toBe(true);
  });

  it("stays inside the host's 2 KiB cap at the longest Gateway and title the providers allow", () => {
    const longest = exactAgentSideChatBinding(
      { gatewayUrl: `http://127.0.0.1:7777/${"g".repeat(490)}`, agentId: "a_".padEnd(128, "x"), sessionId: "s_".padEnd(128, "y") },
      "n".repeat(120),
    );
    expect(new TextEncoder().encode(JSON.stringify(longest)).length).toBeLessThan(PROJECT_SIDE_BINDING_MAX_BYTES);
    expect(copyBoundedChatBinding(longest)).toEqual({ ok: true, binding: longest });
  });

  it("names only params the manifest's right-slot side chat restores (projectId included)", async () => {
    const manifest = (await import("../lens-plugin.json")).default as {
      contributes: { surfaces: Array<{ id: string; slot: string; restorableParams?: string[] }> };
    };
    const surface = manifest.contributes.surfaces.find((candidate) => candidate.id === "nexus-side-chat")!;
    expect(surface.slot).toBe("right");
    const params = Object.keys(exactAgentSideChatTarget(ADA, "ada", "project-7").params);
    expect(params.every((key) => surface.restorableParams!.includes(key))).toBe(true);
    expect(surface.restorableParams).toContain("projectId");
  });

  it("classifies exact, older name-bearing and malformed bindings", () => {
    const exact = exactAgentSideChatBinding(ADA, "ada");
    expect(classifySideChatBinding(exact)).toEqual({ kind: "exact", identity: ADA });
    expect(classifySideChatBinding(undefined)).toEqual({ kind: "other" });
    expect(classifySideChatBinding({ ...exact, resolverId: "egregore.session" })).toEqual({ kind: "other" });
    expect(
      classifySideChatBinding({ resolverId: "lens.nexus.conversation", target: { mode: "thread", target: "ops" } }),
    ).toEqual({ kind: "other" });
    for (const target of [
      { mode: "session", gatewayUrl: GATEWAY, agentId: "a_ada" },
      { mode: "dm", ...ADA },
      { mode: "session", ...ADA, extra: "x" },
      { mode: "session", ...ADA, sessionId: "" },
    ]) {
      expect(classifySideChatBinding({ ...exact, target } as ChatPaneBinding)).toEqual({ kind: "malformed" });
    }
  });

  it("agrees only on the exact tuple; display and provenance params are not identity", () => {
    const params = exactAgentSideChatTarget(ADA, "ada", "project-7").params;
    expect(exactAgentParamsAgree(ADA, { ...params, target: "renamed", view: "brief", projectId: "other" })).toBe(true);
    for (const change of [
      { gatewayUrl: "http://localhost:7777" },
      { agentId: "a_bob" },
      { sessionId: "s_2" },
      { mode: "dm" },
      { me: "ada" },
    ]) {
      expect(exactAgentParamsAgree(ADA, { ...params, ...change })).toBe(false);
    }
  });
});

describe("exact agent side chat: render, restore and rename", () => {
  it("restores after a restart onto the exact captured identity", async () => {
    const first = await harness();
    const opened = exactAgentSideChatTarget(ADA, "ada", "project-7");
    first.ui.dispose();
    // A fresh plugin instance renders the persisted params and binding.
    const { ui, invoke } = await harness();
    const SideChat = makeSideChat(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={() => {}} />);
    await act(async () => {});

    expect(screen.getByTestId("nexus-conversation")).toBeTruthy();
    const reads = sessionReads(invoke);
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((args) => args.agentId === "a_ada" && args.sessionId === "s_1")).toBe(true);
  });

  it.each([
    ["another session", { sessionId: "s_2" }],
    ["another agent", { agentId: "a_bob" }],
    ["another Gateway", { gatewayUrl: "http://localhost:7777" }],
    ["an agent-viewpoint lane", { me: "ada" }],
  ])("refuses restored params naming %s than the binding: nothing loads", async (_label, change) => {
    const { ui, invoke } = await harness();
    const opened = exactAgentSideChatTarget(ADA, "ada", "project-7");
    invoke.mockClear();
    const SideChat = makeSideChat(ui);
    render(
      <SideChat params={{ ...opened.params, ...change }} chatBinding={opened.chatBinding} active updateParams={() => {}} />,
    );
    await act(async () => {});

    expect(screen.getByTestId("nexus-side-chat-unavailable").textContent).toContain("Unavailable");
    expect(screen.queryByTestId("nexus-conversation")).toBeNull();
    expect(sessionReads(invoke)).toEqual([]);
  });

  it("refuses a malformed Nexus binding the same way", async () => {
    const { ui, invoke } = await harness();
    const opened = exactAgentSideChatTarget(ADA, "ada", "project-7");
    invoke.mockClear();
    const SideChat = makeSideChat(ui);
    render(
      <SideChat
        params={opened.params}
        chatBinding={{ ...opened.chatBinding!, target: { ...opened.chatBinding!.target, extra: "x" } }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});
    expect(screen.getByTestId("nexus-side-chat-unavailable")).toBeTruthy();
    expect(sessionReads(invoke)).toEqual([]);
  });

  it("retitles the tab to the agent's current name; identity and reads stay exact", async () => {
    const { ui, invoke, roster } = await harness();
    const opened = exactAgentSideChatTarget(ADA, "ada", "project-7");
    const updateParams = vi.fn();
    const SideChat = makeSideChat(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={updateParams} />);
    await act(async () => {});
    expect(updateParams).not.toHaveBeenCalled();

    roster.members = [{ name: "ada-2", agentId: "a_ada", sessionId: "s_1", agent: "claude", presence: "online" }];
    await act(async () => {
      await ui.store.refresh();
    });

    expect(updateParams).toHaveBeenCalledWith({ target: "ada-2" }, { title: "ada-2" });
    expect(sessionReads(invoke).every((args) => args.agentId === "a_ada" && args.sessionId === "s_1")).toBe(true);
  });

  it("never retitles from a roster of another Gateway or another session", async () => {
    const { ui } = await harness(
      [{ name: "ada-2", agentId: "a_ada", sessionId: "s_1", agent: "claude", presence: "online" }],
      "http://localhost:7777",
    );
    const opened = exactAgentSideChatTarget(ADA, "ada", "project-7");
    const updateParams = vi.fn();
    const SideChat = makeSideChat(ui);
    render(<SideChat params={opened.params} chatBinding={opened.chatBinding} active updateParams={updateParams} />);
    await act(async () => {});
    expect(updateParams).not.toHaveBeenCalled();
    cleanup();

    const other = await harness([
      { name: "ada-2", agentId: "a_ada", sessionId: "s_2", agent: "claude", presence: "online" },
    ]);
    const SideChatOther = makeSideChat(other.ui);
    render(<SideChatOther params={opened.params} chatBinding={opened.chatBinding} active updateParams={updateParams} />);
    await act(async () => {});
    expect(updateParams).not.toHaveBeenCalled();
  });

  it("scopes the tab-inspect gesture to the exact tab when two agents share a name", async () => {
    const { ui } = await harness([
      { name: "ada", agentId: "a_ada", sessionId: "s_1", agent: "claude", presence: "online" },
      { name: "ada", agentId: "a_twin", sessionId: "s_9", agent: "claude", presence: "online" },
    ]);
    const first = exactAgentSideChatTarget(ADA, "ada", "project-7");
    const twin = exactAgentSideChatTarget({ gatewayUrl: GATEWAY, agentId: "a_twin", sessionId: "s_9" }, "ada", "project-7");
    const SideChat = makeSideChat(ui);
    render(
      <>
        <SideChat params={first.params} chatBinding={first.chatBinding} active updateParams={() => {}} />
        <SideChat params={twin.params} chatBinding={twin.chatBinding} active updateParams={() => {}} />
      </>,
    );
    await act(async () => {});
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("lens:pane-tab-inspect", {
          detail: { extensionId: "lens.nexus", extensionSurfaceId: "nexus-side-chat", params: twin.params },
        }),
      );
    });

    expect(screen.getAllByTestId("nexus-side-chat-brief")).toHaveLength(1);
    expect(screen.getAllByTestId("nexus-conversation")).toHaveLength(1);
  });

  it("normalizes complete pre-upgrade session targets while refusing name-only or distinct identities", () => {
    const exact = exactAgentSideChatBinding(ADA, "ada").target;
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "ada",
        gatewayUrl: GATEWAY,
        agentId: "a_ada",
        sessionId: "s_1",
      }),
    ).toEqual(exact);

    // Negative control: name-only pre-upgrade target must NEVER be promoted.
    expect(normalizeNexusChatBindingTarget({ mode: "session", target: "ada" })).toEqual({
      mode: "session",
      target: "ada",
    });
    // Malformed empty display target or padded IDs stay untouched (not laundered).
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "",
        gatewayUrl: GATEWAY,
        agentId: "a_ada",
        sessionId: "s_1",
      }),
    ).toEqual({
      mode: "session",
      target: "",
      gatewayUrl: GATEWAY,
      agentId: "a_ada",
      sessionId: "s_1",
    });
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "ada",
        gatewayUrl: ` ${GATEWAY} `,
        agentId: "a_ada",
        sessionId: "s_1",
      }),
    ).toEqual({
      mode: "session",
      target: "ada",
      gatewayUrl: ` ${GATEWAY} `,
      agentId: "a_ada",
      sessionId: "s_1",
    });
    // Missing any required ID stays untouched.
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "ada",
        agentId: "a_ada",
        sessionId: "s_1",
      }),
    ).toEqual({
      mode: "session",
      target: "ada",
      agentId: "a_ada",
      sessionId: "s_1",
    });
    // Extra selector (e.g. me) stays untouched.
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "ada",
        gatewayUrl: GATEWAY,
        agentId: "a_ada",
        sessionId: "s_1",
        me: "bob",
      }),
    ).toEqual({
      mode: "session",
      target: "ada",
      gatewayUrl: GATEWAY,
      agentId: "a_ada",
      sessionId: "s_1",
      me: "bob",
    });
    // Distinct Gateway/session/agent never collapses.
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "ada",
        gatewayUrl: "http://127.0.0.1:4200",
        agentId: "a_ada",
        sessionId: "s_1",
      }),
    ).not.toEqual(exact);
    expect(
      normalizeNexusChatBindingTarget({
        mode: "session",
        target: "ada",
        gatewayUrl: GATEWAY,
        agentId: "a_ada",
        sessionId: "s_2",
      }),
    ).not.toEqual(exact);
  });
});
