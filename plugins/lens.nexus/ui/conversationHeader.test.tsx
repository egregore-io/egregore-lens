// @vitest-environment jsdom
// C36 first consumer: the Nexus conversation surface's header descriptor.
// Identity is resolved ONLY from the captured {gatewayUrl, agentId, sessionId};
// a different Gateway, an unknown or ambiguous member, or no captured source
// shows no avatar, subtitle or status (never a successor's or a same-named
// agent's). Threads and DMs supply a title only. Harness as in
// conversationSource.test.tsx: fake backend invoke, real NexusUi.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { Identicon } from "@lens/plugin";
import { registerBundledExtension } from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { resolvePaneContribution, type WorkbenchPane } from "@/ui/workbench/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import manifest from "../lens-plugin.json";
import plugin from "./index";
import { makeConversationHeader } from "./conversationHeader";
import { NexusUi } from "./runtime";
import { avatarForMember } from "./store";
import type {
  PluginContext,
  SurfaceBindOptions,
  SurfaceHeaderControls,
  SurfaceHeaderInstance,
} from "./plugin-api";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const A = "http://127.0.0.1:7777";
const B = "http://127.0.0.1:8888";
const ONE = { agentId: "a_one", sessionId: "s_one" };
const LINKED = { mode: "session", target: "one", ...ONE, gatewayUrl: A };

type Member = Record<string, unknown>;
const disposers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
});

async function harness(members: Member[], gateway = A, connected = true) {
  const backend = {
    gateway,
    connected,
    members,
    failMembers: false,
    holdMembers: false,
  };
  const held: Array<{ resolve(): void; reject(error: Error): void }> = [];
  const invoke = vi.fn(async (verb: string) => {
    if (verb === "status") {
      return {
        configured: true,
        connected: backend.connected,
        writeAuthenticated: true,
        gatewayUrl: backend.gateway,
        recordingMode: "gateway",
      };
    }
    if (verb === "members") {
      if (backend.holdMembers) {
        const roster = backend.members;
        return new Promise((resolve, reject) =>
          held.push({ resolve: () => resolve({ members: roster }), reject }));
      }
      if (backend.failMembers) throw new Error("roster unavailable");
      return { members: backend.members };
    }
    if (verb === "threads") return { threads: [{ name: "general", members: ["one"], lastAt: Date.now() }] };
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
  await ui.store.refresh();
  const refresh = async (next: Partial<typeof backend>) => {
    Object.assign(backend, next);
    await act(async () => {
      await ui.store.refresh();
    });
  };
  return { ui, refresh, backend, held };
}

function instance(params: Record<string, string>): SurfaceHeaderInstance {
  return Object.freeze({ surfaceInstanceId: "pane-1", params: Object.freeze({ ...params }) });
}

const member = (extra: Member = {}): Member => ({
  name: "one",
  ...ONE,
  identity: "identity-one",
  agent: "claude",
  presence: "online",
  ...extra,
});

describe("Nexus conversation header descriptor", () => {
  it("names, draws, labels and shows presence for the exact captured member", async () => {
    // A same-named agent with other ids is on the same roster.
    const { ui } = await harness([
      member(),
      { name: "one", agentId: "a_other", sessionId: "s_other", agent: "codex", presence: "offline" },
    ]);
    const handle = makeConversationHeader(ui)(instance(LINKED));
    const exact = ui.memberForAgent("one", { ...ONE, gatewayUrl: A })!;
    expect(handle.getSnapshot()).toEqual({
      title: "one",
      leading: { kind: "avatar", seed: avatarForMember(exact, ui.store.getSnapshot().avatars).seed },
      subtitle: "claude",
      status: { tone: "positive", label: "online" },
    });
    expect((handle.getSnapshot()?.leading as { seed: string }).seed).toBe("identity-one");
  });

  it("keeps a stable snapshot until the roster changes, then follows rename and presence", async () => {
    const { ui, refresh } = await harness([member()]);
    const handle = makeConversationHeader(ui)(instance(LINKED));
    const listener = vi.fn();
    const unsubscribe = handle.subscribe(listener);
    const first = handle.getSnapshot();
    expect(handle.getSnapshot()).toBe(first);
    await refresh({ members: [member()] });
    expect(handle.getSnapshot()).toBe(first);
    await refresh({ members: [member({ name: "uno" })] });
    expect(listener).toHaveBeenCalled();
    expect(handle.getSnapshot()?.title).toBe("uno");
    await refresh({ members: [member({ name: "uno", presence: "offline" })] });
    expect(handle.getSnapshot()?.status).toEqual({ tone: "neutral", label: "offline" });
    await refresh({ members: [member({ name: "uno", presence: "busy" })] });
    expect(handle.getSnapshot()?.status).toEqual({ tone: "positive", label: "online" });
    unsubscribe();
    listener.mockClear();
    await refresh({ members: [member({ name: "again" })] });
    expect(listener).not.toHaveBeenCalled();
  });

  it("omits the subtitle when the member reports no harness", async () => {
    const { ui } = await harness([member({ agent: "" })]);
    const descriptor = makeConversationHeader(ui)(instance(LINKED)).getSnapshot();
    expect(descriptor).not.toHaveProperty("subtitle");
    expect(descriptor?.title).toBe("one");
  });

  it("shows no identity while connected to another Gateway, even with the same ids", async () => {
    const { ui, refresh } = await harness([member()], B);
    const handle = makeConversationHeader(ui)(instance(LINKED));
    expect(handle.getSnapshot()).toBeNull();
    await refresh({ gateway: A });
    expect(handle.getSnapshot()?.title).toBe("one");
    await refresh({ gateway: B });
    expect(handle.getSnapshot()).toBeNull();
  });

  it("shows no identity while disconnected or without a captured Gateway", async () => {
    const disconnected = await harness([member()], A, false);
    expect(makeConversationHeader(disconnected.ui)(instance(LINKED)).getSnapshot()).toBeNull();
    const { ui } = await harness([member()]);
    const { gatewayUrl: _omit, ...uncaptured } = LINKED;
    expect(makeConversationHeader(ui)(instance(uncaptured)).getSnapshot()).toBeNull();
    expect(makeConversationHeader(ui)(instance({ ...LINKED, gatewayUrl: " " })).getSnapshot()).toBeNull();
  });

  it("shows no identity for an unknown member or a successor with the same name", async () => {
    const { ui } = await harness([
      member({ agentId: "a_successor", sessionId: "s_successor" }),
    ]);
    expect(makeConversationHeader(ui)(instance(LINKED)).getSnapshot()).toBeNull();
    expect(
      makeConversationHeader(ui)(instance({ ...LINKED, agentId: "", sessionId: "" })).getSnapshot(),
    ).toBeNull();
  });

  it("shows no identity for an ambiguous member", async () => {
    const { ui } = await harness([member(), member({ name: "one-copy" })]);
    expect(makeConversationHeader(ui)(instance(LINKED)).getSnapshot()).toBeNull();
  });

  it("gives threads and DMs a title only", async () => {
    const { ui } = await harness([member()]);
    expect(makeConversationHeader(ui)(instance({ mode: "thread", target: "general" })).getSnapshot())
      .toEqual({ title: "# general" });
    expect(makeConversationHeader(ui)(instance({ mode: "dm", target: "one" })).getSnapshot())
      .toEqual({ title: "✉ one" });
    expect(makeConversationHeader(ui)(instance({ mode: "thread", target: "" })).getSnapshot()).toBeNull();
  });
});

describe("Nexus conversation header roster provenance", () => {
  const ON_B = { ...LINKED, gatewayUrl: B };
  const memberOnB = (extra: Member = {}): Member =>
    member({ name: "only-on-B", identity: "identity-from-B", ...extra });

  it("never shows Gateway A's roster in a pane captured on B after B's roster read fails", async () => {
    const { ui, refresh } = await harness([member({ name: "only-on-A", identity: "identity-from-A" })]);
    const handle = makeConversationHeader(ui)(instance(ON_B));
    expect(handle.getSnapshot()).toBeNull();
    await refresh({ gateway: B, failMembers: true });
    expect(ui.store.getSnapshot().errors.members).toContain("roster unavailable");
    expect(ui.store.getSnapshot().status?.gatewayUrl).toBe(B);
    expect(handle.getSnapshot()).toBeNull();
    // B's own roster, once read, is used.
    await refresh({ failMembers: false, members: [memberOnB()] });
    expect(handle.getSnapshot()?.title).toBe("only-on-B");
    expect((handle.getSnapshot()?.leading as { seed: string }).seed).toBe("identity-from-B");
  });

  it("refuses a retained roster when the latest read of the SAME Gateway failed", async () => {
    const { ui, refresh } = await harness([member()]);
    const handle = makeConversationHeader(ui)(instance(LINKED));
    expect(handle.getSnapshot()?.title).toBe("one");
    await refresh({ failMembers: true });
    expect(handle.getSnapshot()).toBeNull();
    await refresh({ failMembers: false });
    expect(handle.getSnapshot()?.title).toBe("one");
  });

  it("holds no identity across a held refresh that switches the source", async () => {
    const { ui, backend, held } = await harness([member({ name: "only-on-A", identity: "identity-from-A" })]);
    const onA = makeConversationHeader(ui)(instance(LINKED));
    const onB = makeConversationHeader(ui)(instance(ON_B));
    expect(onA.getSnapshot()?.title).toBe("only-on-A");
    Object.assign(backend, { gateway: B, holdMembers: true, members: [memberOnB()] });
    let pending!: Promise<void>;
    await act(async () => {
      pending = ui.store.refresh();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    // Status B is not committed without its roster: B shows nothing yet.
    expect(onB.getSnapshot()).toBeNull();
    await act(async () => {
      held[0]!.resolve();
      await pending;
    });
    expect(onB.getSnapshot()?.title).toBe("only-on-B");
    expect((onB.getSnapshot()?.leading as { seed: string }).seed).toBe("identity-from-B");
    expect(onA.getSnapshot()).toBeNull();
    // A second held refresh that FAILS leaves B with no identity.
    Object.assign(backend, { members: [memberOnB({ name: "renamed" })] });
    await act(async () => {
      pending = ui.store.refresh();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(held).toHaveLength(2));
    await act(async () => {
      held[1]!.reject(new Error("roster unavailable"));
      await pending;
    });
    expect(onB.getSnapshot()).toBeNull();
  });

  it.each([
    ["unknown", "the literal unknown"],
    ["", "an empty presence"],
    ["idle", "an unrecognised presence"],
  ])("never reads %j (%s) as offline", async (presence) => {
    const { ui } = await harness([member({ presence })]);
    const descriptor = makeConversationHeader(ui)(instance(LINKED)).getSnapshot();
    expect(descriptor?.title).toBe("one");
    expect(descriptor?.status?.label).not.toBe("offline");
    expect(descriptor?.status).toEqual({ tone: "neutral", label: "unknown" });
  });

  it("renders offline only for explicit offline evidence", async () => {
    const { ui } = await harness([member({ presence: "offline" })]);
    expect(makeConversationHeader(ui)(instance(LINKED)).getSnapshot()?.status)
      .toEqual({ tone: "neutral", label: "offline" });
  });
});

describe("Nexus conversation header through the host seat", () => {
  it("renders name, avatar, harness and presence, and follows a rename live", async () => {
    const { ui, refresh } = await harness([member()]);
    const extension = registerBundledExtension(
      { id: "lens.c36.nexus-consumer", name: "Nexus", description: "d", status: "installed", Icon: () => null },
      (host) => host.surfaces.register({
        id: "nexus-conversation",
        label: "Nexus",
        description: "d",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "under",
        header: "descriptor",
        headerFactory: makeConversationHeader(ui),
        Render: () => null,
      }),
      { source: "manifest" },
    );
    disposers.push(() => void extension.dispose());
    const pane: WorkbenchPane = {
      ["active"]: true,
      chrome: "main",
      id: "pane-1",
      kind: "extension",
      slot: "main",
      title: "Nexus",
      extensionId: extension.id,
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "pane-1",
      params: LINKED,
    };
    const HeaderControls = resolvePaneContribution(pane)!.HeaderControls!;
    const view = render(<HeaderControls pane={pane} paneId="pane-1" slot="main" />);
    const field = (name: string) =>
      view.container.querySelector(`[data-surface-header="${name}"]`);
    expect(field("title")?.textContent).toBe("one");
    expect(field("subtitle")?.textContent).toBe("claude");
    expect(screen.getByRole("img", { name: "Status: online" })).toBeTruthy();
    expect(field("avatar")?.innerHTML).toBe(
      renderToStaticMarkup(<Identicon seed="identity-one" className="lens-shell-glyph-sm u-shrink-0" />),
    );
    await refresh({ members: [member({ name: "uno", presence: "offline" })] });
    expect(field("title")?.textContent).toBe("uno");
    expect(screen.getByRole("img", { name: "Status: offline" })).toBeTruthy();
    await refresh({ gateway: B });
    expect(field("title")).toBeNull();
    expect(field("avatar")).toBeNull();
    expect(view.container.querySelector(".lens-header-chip .u-truncate")?.textContent).toBe("Nexus");
    expect(field("avatar")).toBeNull();
  });
});

describe("Nexus conversation header provenance through the host seat", () => {
  it("does not paint A's avatar in a pane captured on B after B's roster read fails", async () => {
    const { ui, refresh } = await harness([member({ name: "only-on-A", identity: "identity-from-A" })]);
    const extension = registerBundledExtension(
      { id: "lens.c36.nexus-provenance", name: "Nexus", description: "d", status: "installed", Icon: () => null },
      (host) => host.surfaces.register({
        id: "nexus-conversation",
        label: "Nexus",
        description: "d",
        preferredChrome: "main",
        preferredSlot: "main",
        headerInset: "under",
        header: "descriptor",
        headerFactory: makeConversationHeader(ui),
        Render: () => null,
      }),
      { source: "manifest" },
    );
    disposers.push(() => void extension.dispose());
    const pane: WorkbenchPane = {
      ["active"]: true,
      chrome: "main",
      id: "pane-b",
      kind: "extension",
      slot: "main",
      title: "Nexus",
      extensionId: extension.id,
      extensionSurfaceId: "nexus-conversation",
      surfaceId: "pane-b",
      params: { ...LINKED, gatewayUrl: B },
    };
    const HeaderControls = resolvePaneContribution(pane)!.HeaderControls!;
    const view = render(<HeaderControls pane={pane} paneId="pane-b" slot="main" />);
    const field = (name: string) => view.container.querySelector(`[data-surface-header="${name}"]`);
    expect(field("avatar")).toBeNull();
    await refresh({ gateway: B, failMembers: true });
    expect(field("avatar")).toBeNull();
    expect(field("status")).toBeNull();
    expect(field("subtitle")).toBeNull();
    expect(view.container.querySelector(".lens-header-chip .u-truncate")?.textContent).toBe("Nexus");
  });
});

describe("Nexus conversation surface registration", () => {
  it("declares the seat in the manifest and binds it beside the header right controls", async () => {
    const surface = manifest.contributes.surfaces.find((entry) => entry.id === "nexus-conversation")!;
    expect(surface).toMatchObject({ header: "descriptor", headerRightControls: true });
    const options = new Map<string, SurfaceBindOptions | undefined>();
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "status") return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: A, recordingMode: "gateway" };
      if (verb === "members") return { members: [member()] };
      if (verb === "threads") return { threads: [{ name: "general", members: ["one", "two"], lastAt: Date.now() }] };
      return {};
    });
    const ctx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      surfaces: { bind: (id: string, _render: unknown, bindOptions?: SurfaceBindOptions) => options.set(id, bindOptions) },
      rail: { bind: () => {} },
      commands: { bind: () => {} },
      projectIntegrations: { bind: () => {} },
      nav: { openSurface: vi.fn() },
      plugins: { bind: vi.fn(async () => {}) },
      backend: { invoke },
      storage: { has: () => false, get: (_key: string, fallback: unknown) => fallback, set: async () => {}, delete: async () => {}, keys: () => [], clear: async () => {} },
      events: { on: () => () => {} },
      fail: vi.fn(),
      chatPlane: createChatPlaneContract(),
    } as unknown as PluginContext;
    await plugin.activate(ctx);
    disposers.push(() => void plugin.deactivate?.());
    const conversation = options.get("nexus-conversation");
    expect(conversation?.header).toBeTypeOf("function");
    expect(conversation?.HeaderRightControls).toBeTypeOf("function");
    // Only the conversation surface supplies a descriptor.
    expect([...options].filter(([, value]) => value?.header).map(([id]) => id)).toEqual(["nexus-conversation"]);

    // The existing header right controls still render for a thread.
    const Right = conversation!.HeaderRightControls as SurfaceHeaderControls;
    render(
      <Right
        active
        pane={{ id: "p", active: true, params: { mode: "thread", target: "general" } } as never}
        updateParams={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByText("◇ 2 members")).toBeTruthy());

    // The bound factory resolves through the activated plugin's own store.
    const handle = conversation!.header!(instance({ mode: "thread", target: "general" }));
    expect(handle.getSnapshot()).toEqual({ title: "# general" });
  });
});
