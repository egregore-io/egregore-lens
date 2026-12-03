// @vitest-environment jsdom
// C36 first consumer through its ACTUAL registration: the real lens.nexus
// manifest and entry registered by the manifest plane, the lazy header factory
// seated in the synthesized host header, the real plugin activation, and the
// manifest-declared HeaderRightControls beside it. Only the native backend
// transport is faked.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Identicon } from "@lens/plugin";
import { renderToStaticMarkup } from "react-dom/server";
import {
  listRegisteredExtensions,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
import "@/stores/extensions/extensionPaneContributions";
import { resolvePaneContribution, type WorkbenchPane } from "@/ui/workbench/protocol";
import { loadManifests } from "@/plugin/loadManifests";
import {
  __resetPluginActivations,
  registerManifestPlugins,
} from "@/plugin/registerManifestPlugins";
import type { LensPlugin } from "@/plugin/plugin";
import { createTestRuntime, installLensRuntime } from "@/runtime";
import manifest from "../lens-plugin.json";
import nexus from "./index";

const A = "http://127.0.0.1:7777";
const fake = vi.hoisted(() => {
  const fake = {
    members: [] as Record<string, unknown>[],
    calls: [] as string[],
    // One fake host: Nexus backend verbs and plugin interop wires alike.
    async reply(wire: string): Promise<unknown> {
      fake.calls.push(wire);
      if (wire === "plugins.interop_bootstrap") {
        return {
          ok: true,
          value: { managementLease: "m", plugins: { "lens.nexus": { callerLease: "c", ownerLease: "o" } } },
        };
      }
      if (wire.startsWith("plugins.interop_")) return { ok: true, value: null };
      if (wire === "nexus.status") {
        return { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: "http://127.0.0.1:7777", recordingMode: "gateway" };
      }
      if (wire === "nexus.members") return { members: fake.members };
      if (wire === "nexus.threads") return { threads: [{ name: "general", members: ["one", "two"], lastAt: Date.now() }] };
      return {};
    },
  };
  return fake;
});

vi.mock("@/runtime/transports/nativeBackend", () => ({
  hasBackendBridge: () => false,
  invokeBackend: vi.fn((wire: string) => fake.reply(wire)),
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const SESSION_PANE: WorkbenchPane = {
  ["active"]: true,
  chrome: "main",
  id: "pane-session",
  kind: "extension",
  slot: "main",
  title: "Nexus",
  extensionId: "lens.nexus",
  extensionSurfaceId: "nexus-conversation",
  surfaceId: "pane-session",
  params: { mode: "session", target: "one", agentId: "a_one", sessionId: "s_one", gatewayUrl: A },
};
const THREAD_PANE = {
  id: "pane-thread",
  active: true,
  params: { mode: "thread", target: "general" },
} as unknown as WorkbenchPane;

beforeEach(async () => {
  // Plugin interop reaches the host through the Lens runtime contract (T-568).
  installLensRuntime(createTestRuntime({ plugins: { invokeInterop: (wire: string) => fake.reply(wire) } }));
  __resetPluginActivations();
  await unregisterExtension("lens.nexus");
  fake.calls.length = 0;
  fake.members = [
    { name: "one", agentId: "a_one", sessionId: "s_one", identity: "identity-one", agent: "claude", presence: "online" },
  ];
});
afterEach(async () => {
  cleanup();
  await unregisterExtension("lens.nexus");
});

function registerNexus() {
  const result = registerManifestPlugins({
    manifests: loadManifests(() => [{ folder: "lens.nexus", raw: structuredClone(manifest) }]),
    entries: { "lens.nexus": async () => ({ default: nexus as unknown as LensPlugin }) },
  });
  expect(result.failed).toEqual([]);
  return listRegisteredExtensions().find((extension) => extension.id === "lens.nexus")!;
}

describe("Nexus conversation header through the lazy manifest registration", () => {
  it("seats the real plugin's descriptor beside its header right controls, and retires it with the plugin", async () => {
    const extension = registerNexus();
    const conversation = extension.surfaces.find((surface) => surface.id === "nexus-conversation")!;
    expect(conversation.header).toBe("descriptor");
    expect(conversation.headerFactory).toBeTypeOf("function");
    expect(conversation.HeaderRightControls).toBeTypeOf("function");
    expect(conversation.HeaderControls).toBeUndefined();

    const HeaderControls = resolvePaneContribution(SESSION_PANE)!.HeaderControls!;
    const header = render(<HeaderControls pane={SESSION_PANE} paneId="pane-session" slot="main" />);
    const field = (name: string) => header.container.querySelector(`[data-surface-header="${name}"]`);
    // The lazy factory activates the plugin. Activation reads the roster for
    // the permission-request watch (9e98ed99), and the descriptor draws the
    // agent from that read.
    await waitFor(() => expect(fake.calls).toContain("plugins.interop_activate"));
    await waitFor(() => expect(field("title")?.textContent).toBe("one"));

    // The manifest-declared right controls render through their own lazy
    // seat; their thread read loads the plugin's store (no second poller).
    const Right = conversation.HeaderRightControls!;
    render(<Right active pane={THREAD_PANE} updateParams={() => {}} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "Members (2)" })).toBeTruthy());
    await waitFor(() => expect(field("title")?.textContent).toBe("one"));
    expect(screen.getByRole("img", { name: "Claude, online" }).getAttribute("data-presentation-mark")).toBe("claude-code");
    expect(field("status")).toBeNull();
    expect(field("avatar")?.innerHTML).toBe(
      renderToStaticMarkup(<Identicon seed="identity-one" className="lens-shell-glyph-sm u-shrink-0" />),
    );

    // Removing the plugin retires the descriptor with the seat still mounted.
    await act(async () => {
      await unregisterExtension("lens.nexus");
    });
    expect(field("title")).toBeNull();
    expect(field("avatar")).toBeNull();
    expect(header.container.querySelector(".lens-header-chip .u-truncate")?.textContent).toBe("Nexus");
  });

  it("drops the previous activation's identity on retry and rebuilds it from the new activation", async () => {
    const extension = registerNexus();
    const conversation = extension.surfaces.find((surface) => surface.id === "nexus-conversation")!;
    const HeaderControls = resolvePaneContribution(SESSION_PANE)!.HeaderControls!;
    const header = render(<HeaderControls pane={SESSION_PANE} paneId="pane-session" slot="main" />);
    const field = (name: string) => header.container.querySelector(`[data-surface-header="${name}"]`);
    const Right = conversation.HeaderRightControls!;
    const right = render(<Right active pane={THREAD_PANE} updateParams={() => {}} />);
    await waitFor(() => expect(field("title")?.textContent).toBe("one"));
    right.unmount();

    fake.members = [
      { name: "renamed", agentId: "a_one", sessionId: "s_one", identity: "identity-one", agent: "codex", presence: "offline" },
    ];
    act(() => {
      extension.projectIntegrations[0]!.activation!.retry();
    });
    // The new activation's store starts empty: no identity from the old one.
    await waitFor(() => expect(field("title")).toBeNull());
    render(<Right active pane={THREAD_PANE} updateParams={() => {}} />);
    await waitFor(() => expect(field("title")?.textContent).toBe("renamed"));
    const mark = screen.getByRole("img", { name: "Codex, offline" });
    expect(mark.getAttribute("data-presentation-mark")).toBe("codex");
    expect(mark.getAttribute("data-emphasis")).toBe("muted");
  });
});
