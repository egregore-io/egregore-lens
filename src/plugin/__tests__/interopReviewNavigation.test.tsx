// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { LayoutMaxProvider, LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { SettingsProvider, useSettings } from "@/stores/workbench/appChrome";
import { NavigationProvider, useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { useWorkbenchViewActivationEvents } from "@/ui/workbench/routing/viewActivation";
import { registerDefaultWorkbenchViews } from "@/ui/workbench/views/register";
import { SettingsPage, SettingsContentPane, SettingsRailPane } from "@/ui/features/app-pages/SettingsPage";
import { registerNativeSettingsContributions } from "@/ui/features/app-pages/settings/nativeSettingsContributions";
import { invokeBackend } from "@/runtime/transports/nativeBackend";
import { PluginNavBridge } from "../registerManifestPlugins";
import { createPluginInteropHandle, type PluginInteropHandle } from "../interop";
import type { PluginManifest } from "@lens/plugin";

vi.mock("@/runtime/transports/nativeBackend", () => ({ invokeBackend: vi.fn(), hasBackendBridge: () => false }));
vi.mock("@/runtime/transports/nativeEvents", () => ({ nativeListen: vi.fn(async () => () => undefined) }));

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
  registerDefaultWorkbenchViews();
  registerNativeSettingsContributions();
  vi.mocked(invokeBackend).mockImplementation(async wire => {
    if (wire.endsWith("bootstrap")) return { ok: true, value: { managementLease: "management", plugins: { [manifest.id]: { callerLease: "caller", ownerLease: "owner" } } } };
    if (wire.endsWith("catalog")) return { ok: true, value: { items: catalog, nextCursor: null } };
    if (wire.endsWith("decisions")) return { ok: true, value: { items: [], nextCursor: null } };
    if (wire.endsWith("begin")) return { ok: false, error: { code: "denied", outcomeUnknown: false } };
    return { ok: true, value: null };
  });
  caller = createPluginInteropHandle(manifest);
});
afterEach(async () => { cleanup(); await caller.retire(); vi.clearAllMocks(); localStorage.clear(); });

function Content({ standalone = false }: { standalone?: boolean }) {
  useWorkbenchViewActivationEvents();
  const layout = useLayoutPort();
  const settings = useSettings();
  const navigation = useNavigation();
  latestNavigation = navigation;
  const active = layout.state.surfaces[layout.state.regions.main.activeSurfaceId ?? ""];
  return <>
    <output data-testid="main-kind">{active?.kind}</output>
    <button onClick={() => settings.setSection("plugins")}>Manual plugins</button>
    <button onClick={() => navigation.to({ kind: "takeover", viewDefId: "settings", params: {} })}>Open settings</button>
    {standalone ? <SettingsPage /> : <><SettingsRailPane /><SettingsContentPane /></>}
  </>;
}
function Shell({ standalone = false, bridge = true }: { standalone?: boolean; bridge?: boolean }) {
  return <LensRuntimeProvider runtime={createTestRuntime()}><WorkbenchEngineProvider><WindowStoreProvider><SessionStoreProvider><LayoutStoreProvider ephemeral><LayoutMaxProvider><SettingsProvider><NavigationProvider>
    {bridge ? <PluginNavBridge /> : null}<Content standalone={standalone} />
  </NavigationProvider></SettingsProvider></LayoutMaxProvider></LayoutStoreProvider></SessionStoreProvider></WindowStoreProvider></WorkbenchEngineProvider></LensRuntimeProvider>;
}

it.each([false, true])("review reaches real Settings content, including mounted standalone=%s, and repeated/back/manual navigation", async standalone => {
  render(<Shell standalone={standalone} />);
  await act(async () => { await caller.api.reviewAccess({ pluginId: "test.provider" }); });
  await screen.findByRole("region", { name: "Reviewer uses Documents" });
  expect(screen.getByTestId("main-kind").textContent).toBe("settings");
  expect(screen.getByTestId("settings-nav-plugins").getAttribute("data-active")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Back to plugins" }));
  expect(screen.queryByRole("region", { name: "Reviewer uses Documents" })).toBeNull();
  await act(async () => { await caller.api.reviewAccess({ pluginId: "test.provider" }); });
  await screen.findByRole("region", { name: "Reviewer uses Documents" });
  await act(async () => { await caller.api.reviewAccess({ pluginId: "test.other" }); });
  await screen.findByRole("region", { name: "Reviewer uses test.other" });
  expect(screen.getByText("Provider missing")).toBeTruthy();
  fireEvent.click(screen.getByTestId("settings-nav-plugins"));
  expect(screen.queryByRole("region", { name: "Reviewer uses test.other" })).toBeNull();
  await act(async () => { await caller.api.reviewAccess({ pluginId: "test.other" }); });
  await screen.findByRole("region", { name: "Reviewer uses test.other" });
  fireEvent.click(screen.getByTestId("settings-nav-appearance"));
  fireEvent.click(screen.getByRole("button", { name: "Manual plugins" }));
  await screen.findByRole("region", { name: "Reviewer" });
  expect(screen.queryByRole("region", { name: "Reviewer uses test.other" })).toBeNull();
  const wires = vi.mocked(invokeBackend).mock.calls.map(([wire]) => wire);
  expect(wires.some(wire => /set_decision|set_discovery|begin|dispatch/.test(wire))).toBe(false);
});

it("invoke failure never opens Settings, and the mounted bridge unregisters/rebinds", async () => {
  const view = render(<Shell />);
  await expect(caller.api.invoke({ pluginId: "test.provider", contract: "docs", version: 1, operation: "read", args: {} })).rejects.toMatchObject({ code: "denied" });
  expect(screen.getByTestId("main-kind").textContent).not.toBe("settings");
  view.rerender(<Shell bridge={false} />);
  await expect(caller.api.reviewAccess({ pluginId: "test.provider" })).rejects.toMatchObject({ code: "unavailable" });
  view.rerender(<Shell />);
  await act(async () => { await caller.api.reviewAccess({ pluginId: "test.provider" }); });
  await waitFor(() => expect(screen.getByTestId("main-kind").textContent).toBe("settings"));
  await screen.findByRole("region", { name: "Reviewer uses Documents" });
});

it("keeps a pending access review attached to its mounted bridge across ordinary navigation updates", async () => {
  render(<Shell />);
  const transport = vi.mocked(invokeBackend);
  const original = transport.getMockImplementation()!;
  let release!: () => void;
  let held = false;
  transport.mockImplementation((wire, args) => {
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
  fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
  expect(screen.getByTestId("main-kind").textContent).toBe("settings");
  expect(latestNavigation).not.toBe(previousNavigation);
  expect(latestNavigation.to).not.toBe(previousNavigation.to);
  const navigate = vi.spyOn(latestNavigation, "to");
  await act(async () => {
    release();
    expect(await pending).toEqual({ status: "fulfilled" });
  });
  await screen.findByRole("region", { name: "Reviewer uses Documents" });
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ kind: "takeover", viewDefId: "settings", params: {} });
  expect(screen.getByTestId("main-kind").textContent).toBe("settings");
});
