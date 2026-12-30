// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, installLensRuntime, LensRuntimeProvider, type LensRuntimeContract } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { SettingsProvider, useSettings } from "@/stores/workbench/appChrome";
import { NavigationProvider, useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { useWorkbenchViewActivationEvents } from "@/ui/workbench/routing/viewActivation";
import { registerDefaultWorkbenchViews } from "@/ui/workbench/views/register";
import { SettingsContentPane, SettingsRailPane } from "@/ui/features/app-pages/SettingsPage";
import { ExtensionsPage } from "@/ui/features/app-pages/ExtensionsPage";
import { registerNativeSettingsContributions } from "@/ui/features/app-pages/settings/nativeSettingsContributions";
import { openSettingsLink } from "@/ui/features/app-pages/settings/settingsLinks";
import { SettingsLinkBridge } from "@/ui/features/app-pages/settings/settingsNavigation";
import { resetPluginAccessStateForTests } from "@/ui/features/app-pages/plugin-access/pluginAccessStore";
import { registerPaneContribution } from "@/ui/workbench/protocol/paneContributions";
import { PluginNavBridge } from "../registerManifestPlugins";
import { createPluginInteropHandle, type PluginInteropHandle } from "../interop";
import type { PluginManifest } from "@lens/plugin";

// The real app registers these in src/ui/scaffolds; the page itself renders below.
for (const id of ["extensions", "agents"] as const) {
  registerPaneContribution({ id, kind: "native", title: id, defaultPane: { kind: id, slot: "main" }, headerInset: "offset", Render: () => null });
}

const invokeInterop = vi.fn();
let testRuntime: LensRuntimeContract;

const manifest = {
  id: "test.review", name: "Reviewer", version: "1", contributes: {}, capabilities: ["plugins:invoke"],
  interop: { dependencies: ["test.provider", "test.other"].map(pluginId => ({ pluginId, contractId: "docs", majorVersion: 1, feature: "Read", reason: "Read documents", required: false, operations: ["read"] })) },
} as PluginManifest;
const catalog = [
  { pluginId: manifest.id, name: "Reviewer", version: "1", installationId: "caller", status: "active", dependencies: manifest.interop!.dependencies, exports: [], discoveryDecision: "pending" },
  { pluginId: "test.provider", name: "Documents", version: "1", installationId: "provider", status: "inactive", dependencies: [], exports: [{ contractId: "docs", majorVersion: 1, title: "Documents", operations: [{ id: "read", title: "Read document", description: "Read", effect: "read", permission: { title: "Read", description: "Read" }, inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: "frontend" }] }], discoveryDecision: "pending" },
];
let caller: PluginInteropHandle;
let latestNavigation: ReturnType<typeof useNavigation>;
beforeEach(() => {
  localStorage.clear();
  resetPluginAccessStateForTests();
  registerDefaultWorkbenchViews();
  registerNativeSettingsContributions();
  invokeInterop.mockReset().mockImplementation(async (wire: string) => {
    if (wire.endsWith("bootstrap")) return { ok: true, value: { managementLease: "management", plugins: { [manifest.id]: { callerLease: "caller", ownerLease: "owner" } } } };
    if (wire.endsWith("catalog")) return { ok: true, value: { items: catalog, nextCursor: null } };
    if (wire.endsWith("decisions")) return { ok: true, value: { items: [], nextCursor: null } };
    if (wire.endsWith("begin")) return { ok: false, error: { code: "denied", outcomeUnknown: false } };
    return { ok: true, value: null };
  });
  testRuntime = createTestRuntime({ plugins: { invokeInterop } });
  installLensRuntime(testRuntime);
  caller = createPluginInteropHandle(manifest);
});
afterEach(async () => { cleanup(); await caller.retire(); vi.clearAllMocks(); localStorage.clear(); });

// plugin access lives on the Plugins marketplace page (app page
// "extensions"), not in Settings. The bridge opens that page on the exact pair.
function mainOf(layout: ReturnType<typeof useLayoutPort>): string {
  const active = layout.state.surfaces[layout.state.regions.main.activeSurfaceId ?? ""];
  if (!active) return "";
  return active.kind === "page" ? `page:${String(active.params?.contributionId)}` : active.kind;
}

function Content({ settings: withSettings = false }: { settings?: boolean }) {
  useWorkbenchViewActivationEvents();
  const layout = useLayoutPort();
  const settings = useSettings();
  const navigation = useNavigation();
  latestNavigation = navigation;
  const main = mainOf(layout);
  return <>
    <output data-testid="main-kind">{main}</output>
    <button onClick={() => settings.setSection("plugins")}>Stale plugins section</button>
    <button onClick={() => navigation.to({ kind: "takeover", viewDefId: "settings", params: {} })}>Open settings</button>
    <button onClick={() => navigation.to({ kind: "app-page", page: "agents" })}>Open agents</button>
    {main === "page:extensions" ? <ExtensionsPage /> : null}
    {withSettings ? <><SettingsRailPane /><SettingsContentPane /></> : null}
  </>;
}
function Shell({ bridge = true, settings = false }: { bridge?: boolean; settings?: boolean }) {
  return <LensRuntimeProvider runtime={testRuntime}><WorkbenchEngineProvider><WindowStoreProvider><SessionStoreProvider><LayoutStoreProvider ephemeral><SettingsProvider><NavigationProvider>
    {bridge ? <PluginNavBridge /> : null}<SettingsLinkBridge /><Content settings={settings} />
  </NavigationProvider></SettingsProvider></LayoutStoreProvider></SessionStoreProvider></WindowStoreProvider></WorkbenchEngineProvider></LensRuntimeProvider>;
}

it("review opens the Plugins page on the exact pair, Back returns where the user came from, and repeats reopen", async () => {
  render(<Shell />);
  fireEvent.click(screen.getByRole("button", { name: "Open agents" }));
  expect(screen.getByTestId("main-kind").textContent).toBe("page:agents");
  await act(async () => { await caller.api.reviewAccess({ pluginId: "test.provider" }); });
  await screen.findByRole("region", { name: "Reviewer uses Documents" });
  expect(screen.getByTestId("main-kind").textContent).toBe("page:extensions");
  expect(screen.getByRole("tab", { name: "Access" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Back to previous view" }));
  await waitFor(() => expect(screen.getByTestId("main-kind").textContent).toBe("page:agents"));
  // The same pair reopens after Back.
  await act(async () => { await caller.api.reviewAccess({ pluginId: "test.provider" }); });
  await screen.findByRole("region", { name: "Reviewer uses Documents" });
  // A second request while the page is open switches to exactly that pair; Back stays on the page.
  await act(async () => { await caller.api.reviewAccess({ pluginId: "test.other" }); });
  await screen.findByRole("region", { name: "Reviewer uses Plugin without a name" });
  expect(screen.getByText("Provider missing")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back to plugins" }));
  await screen.findByRole("region", { name: "Reviewer" });
  expect(screen.getByTestId("main-kind").textContent).toBe("page:extensions");
  const wires = invokeInterop.mock.calls.map(([wire]) => wire as string);
  expect(wires.some(wire => /set_decision|set_discovery|begin|dispatch/.test(wire))).toBe(false);
});

it("a review requested from inside Settings leaves Settings for the Plugins page", async () => {
  render(<Shell settings />);
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  expect(screen.getByTestId("main-kind").textContent).toBe("settings");
  expect(screen.queryByTestId("settings-nav-plugins")).toBeNull();
  await act(async () => { await caller.api.reviewAccess({ pluginId: "test.provider" }); });
  await waitFor(() => expect(screen.getByTestId("main-kind").textContent).toBe("page:extensions"));
  await screen.findByRole("region", { name: "Reviewer uses Documents" });
});

it("old Settings > Plugins links and stale section requests redirect to the Plugins page", async () => {
  render(<Shell settings />);
  act(() => { expect(openSettingsLink("lens://settings/plugins")).toBe(true); });
  await waitFor(() => expect(screen.getByTestId("main-kind").textContent).toBe("page:extensions"));
  await screen.findByRole("region", { name: "Reviewer" });
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  expect(screen.getByTestId("main-kind").textContent).toBe("settings");
  fireEvent.click(screen.getByRole("button", { name: "Stale plugins section" }));
  await waitFor(() => expect(screen.getByTestId("main-kind").textContent).toBe("page:extensions"));
  expect(screen.getByRole("tab", { name: "Access" }).getAttribute("aria-selected")).toBe("true");
});

it("invoke failure never opens plugin access, and the mounted bridge unregisters/rebinds", async () => {
  const view = render(<Shell />);
  await expect(caller.api.invoke({ pluginId: "test.provider", contract: "docs", version: 1, operation: "read", args: {} })).rejects.toMatchObject({ code: "denied" });
  expect(screen.getByTestId("main-kind").textContent).not.toBe("page:extensions");
  view.rerender(<Shell bridge={false} />);
  await expect(caller.api.reviewAccess({ pluginId: "test.provider" })).rejects.toMatchObject({ code: "unavailable" });
  view.rerender(<Shell />);
  await act(async () => { await caller.api.reviewAccess({ pluginId: "test.provider" }); });
  await waitFor(() => expect(screen.getByTestId("main-kind").textContent).toBe("page:extensions"));
  await screen.findByRole("region", { name: "Reviewer uses Documents" });
});

it("keeps a pending access review attached to its mounted bridge across ordinary navigation updates", async () => {
  render(<Shell />);
  const original = invokeInterop.getMockImplementation()!;
  let release!: () => void;
  let held = false;
  invokeInterop.mockImplementation((wire: string, args: Record<string, unknown>) => {
    if (wire.endsWith("catalog") && !held) {
      held = true;
      return new Promise(resolve => { release = () => resolve({ ok: true, value: { items: catalog, nextCursor: null } }); });
    }
    return original(wire, args);
  });
  const pending = caller.api.reviewAccess({ pluginId: "test.provider" }).then(
    () => ({ status: "fulfilled" }), error => ({ status: "rejected", error }),
  );
  await waitFor(() => expect(release).toBeDefined());
  const previousNavigation = latestNavigation;
  // This changes the real NavigationProvider value without unmounting the bridge.
  fireEvent.click(screen.getByRole("button", { name: "Open agents" }));
  expect(latestNavigation).not.toBe(previousNavigation);
  const navigate = vi.spyOn(latestNavigation, "to");
  await act(async () => {
    release();
    expect(await pending).toEqual({ status: "fulfilled" });
  });
  await screen.findByRole("region", { name: "Reviewer uses Documents" });
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "app-page", page: "extensions" });
  expect(screen.getByTestId("main-kind").textContent).toBe("page:extensions");
});
