// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InteropManagementCatalogEntry, InteropPairDecision } from "@/plugin/interopTypes";
import { ExtensionsPage } from "./ExtensionsPage";
import {
  openPluginAccessArea,
  openPluginAccessReview,
  resetPluginAccessStateForTests,
} from "./plugin-access/pluginAccessStore";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(), back: vi.fn(), canGoBack: true,
  bundledExtensions: [] as Array<{ id: string; name: string; description: string; status: string; surfaces: Array<{ id: string; label: string }> }>,
  catalog: vi.fn(), decisions: vi.fn(), decide: vi.fn(), decideDiscovery: vi.fn(), invoke: vi.fn(),
}));
vi.mock("@/stores/extensions", async () => {
  const core = await vi.importActual<typeof import("@/stores/extensions/coreModules")>("@/stores/extensions/coreModules");
  return {
    ...core,
    listBundledExtensions: () => mocks.bundledExtensions,
    getRegisteredExtension: () => undefined,
    listRegisteredExtensions: () => mocks.bundledExtensions,
    registeredExtensionsRevision: () => 0,
    registeredExtensionIsDisabled: () => false,
    setRegisteredExtensionDisabled: () => {},
    syncDisabledExtensions: () => {},
    subscribeRegisteredExtensions: () => () => {},
  };
});
vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigation: () => ({ to: mocks.navigate, back: mocks.back, canGoBack: mocks.canGoBack }),
}));
vi.mock("@/plugin/interop", () => ({ getPluginInteropManagement: () => mocks }));
vi.mock("@/plugin/registerManifestPlugins", () => ({
  getRegisteredPluginManifest: (id: string) => ({ capabilities: id === "example.consumer" ? ["plugins:discover", "plugins:invoke"] : [] }),
}));

let catalog: InteropManagementCatalogEntry[];
let decisions: InteropPairDecision[];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canGoBack = true;
  mocks.bundledExtensions = [];
  resetPluginAccessStateForTests();
  catalog = [
    { pluginId: "example.consumer", installationId: "c", name: "Reader", version: "1", status: "active", exports: [], discoveryDecision: "pending",
      dependencies: [
        { pluginId: "example.provider", contractId: "example.documents", majorVersion: 1, feature: "Document preview", reason: "Preview a document", required: false, operations: ["read"] },
        { contractId: "example.documents", majorVersion: 1, provider: "select", feature: "Pick a source", reason: "Choose where documents come from", required: false, operations: ["read"] },
      ] },
    { pluginId: "example.provider", installationId: "p", name: "Documents", version: "1", status: "active", dependencies: [], discoveryDecision: "pending",
      exports: [{ contractId: "example.documents", majorVersion: 1, title: "Document interface", operations: [{
        id: "read", title: "Read document", description: "Read", effect: "read", permission: { title: "Read", description: "Read" },
        inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: "frontend",
      }] }] },
    { pluginId: "example.mirror", installationId: "m", name: "Mirror", version: "1", status: "active", dependencies: [], discoveryDecision: "pending",
      exports: [{ contractId: "example.documents", majorVersion: 1, title: "Mirror interface", operations: [] }] },
  ];
  decisions = [];
  mocks.catalog.mockImplementation(async () => ({ items: catalog, nextCursor: null }));
  mocks.decisions.mockImplementation(async () => ({ items: decisions, nextCursor: null }));
  mocks.decide.mockImplementation(async (request) => {
    decisions = request.operations.map((operation: string) => ({ pluginId: request.pluginId, contract: request.contract, version: request.version, operation, decision: request.decision }));
  });
  mocks.decideDiscovery.mockImplementation(async (pluginId, decision) => {
    catalog = catalog.map((entry) => entry.pluginId === pluginId ? { ...entry, discoveryDecision: decision } : entry);
  });
});
afterEach(cleanup);

describe("Plugins marketplace page hosts plugin access", () => {
  it("shows the installed-plugin catalogue with Uses, Used by and provider choice on the Access tab, without Settings", async () => {
    render(<ExtensionsPage />);
    expect(screen.queryByRole("button", { name: "Manage plugin access" })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Access" }));
    const reader = await screen.findByRole("region", { name: "Reader" });
    expect(within(reader).getByText("Uses")).toBeTruthy();
    expect(within(reader).getByText("Choose a provider")).toBeTruthy();
    expect(within(reader).getByRole("button", { name: "View interfaces with Mirror" })).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Documents" })).getByText("Used by")).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("tab", { name: "Bundled" }));
    expect(screen.queryByRole("region", { name: "Reader" })).toBeNull();
  });

  it("allows, denies and revokes an operation, and decides discovery, through the host management API only", async () => {
    act(() => openPluginAccessArea());
    render(<ExtensionsPage />);
    const reader = await screen.findByRole("region", { name: "Reader" });
    fireEvent.click(within(reader).getByRole("button", { name: "Deny discovery for Reader" }));
    await waitFor(() => expect(mocks.decideDiscovery).toHaveBeenCalledWith("example.consumer", "deny"));
    fireEvent.click(within(await screen.findByRole("region", { name: "Reader" })).getByRole("button", { name: "View interfaces with Documents" }));
    const pair = await screen.findByRole("region", { name: "Reader uses Documents" });
    for (const [action, label] of [["Allow", "Allowed"], ["Deny", "Denied"], ["Revoke", "Revoked"]] as const) {
      await waitFor(() => expect((within(pair).getByRole("button", { name: `${action} Read document` }) as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(within(pair).getByRole("button", { name: `${action} Read document` }));
      await within(pair).findByText(label);
      expect(mocks.decide).toHaveBeenLastCalledWith({ callerPluginId: "example.consumer", pluginId: "example.provider", contract: "example.documents", version: 1, operations: ["read"], decision: action.toLowerCase() });
    }
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("opens a requested pair exactly, and Back returns to the view that asked", async () => {
    render(<ExtensionsPage />);
    act(() => openPluginAccessReview({ consumerId: "example.consumer", providerId: "example.mirror" }, { returnOnBack: true }));
    const pair = await screen.findByRole("region", { name: "Reader uses Mirror" });
    expect(screen.queryByRole("region", { name: "Reader uses Documents" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Access" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(pair).getByRole("button", { name: "Back to previous view" }));
    expect(mocks.back).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "Reader uses Mirror" })).toBeNull();
  });

  it("a pair requested while the Plugins page is already open goes Back to the catalogue, not away", async () => {
    render(<ExtensionsPage />);
    act(() => openPluginAccessReview({ consumerId: "example.consumer", providerId: "example.provider" }, { returnOnBack: false }));
    const pair = await screen.findByRole("region", { name: "Reader uses Documents" });
    fireEvent.click(within(pair).getByRole("button", { name: "Back to plugins" }));
    expect(mocks.back).not.toHaveBeenCalled();
    await screen.findByRole("region", { name: "Reader" });
  });

  it("an in-page pair opened after a link review returns to the catalogue, never off the page", async () => {
    render(<ExtensionsPage />);
    act(() => openPluginAccessReview({ consumerId: "example.consumer", providerId: "example.provider" }, { returnOnBack: true }));
    await screen.findByRole("region", { name: "Reader uses Documents" });
    act(() => openPluginAccessArea());
    fireEvent.click(within(await screen.findByRole("region", { name: "Reader" })).getByRole("button", { name: "View interfaces with Mirror" }));
    const pair = await screen.findByRole("region", { name: "Reader uses Mirror" });
    fireEvent.click(within(pair).getByRole("button", { name: "Back to plugins" }));
    expect(mocks.back).not.toHaveBeenCalled();
  });

  it("hides core module lens.nexus from the Plugin Store Bundled and top-level Access lists while keeping it resolvable as a dependency provider", async () => {
    mocks.bundledExtensions = [
      { id: "lens.nexus", name: "Nexus", description: "Core Nexus module", status: "installed", surfaces: [{ id: "nexus", label: "Nexus" }] },
      { id: "lens.action-board", name: "Action Board", description: "Tasks and tickets", status: "installed", surfaces: [{ id: "board", label: "Board" }] },
    ];
    catalog = [
      ...catalog,
      {
        pluginId: "lens.nexus",
        installationId: "nx",
        name: "Nexus",
        version: "0.1.0",
        status: "active",
        dependencies: [],
        discoveryDecision: "allow",
        exports: [{ contractId: "lens.nexus.agents", majorVersion: 1, title: "Agents", operations: [] }],
      },
      {
        pluginId: "lens.video",
        installationId: "vid",
        name: "Video",
        version: "0.1.0",
        status: "active",
        exports: [],
        discoveryDecision: "pending",
        dependencies: [
          { pluginId: "lens.nexus", contractId: "lens.nexus.agents", majorVersion: 1, feature: "Agents", reason: "Call agents", required: false, operations: [] },
        ],
      },
    ];
    render(<ExtensionsPage />);
    // Bundled store tab excludes Nexus, keeps optional bundled plugins.
    expect(screen.getByText("Action Board")).toBeTruthy();
    expect(screen.queryByText("Core Nexus module")).toBeNull();

    // Access tab excludes Nexus as a top-level plugin card, but resolves it under Video's Uses.
    fireEvent.click(screen.getByRole("tab", { name: "Access" }));
    const video = await screen.findByRole("region", { name: "Video" });
    expect(within(video).getByRole("button", { name: "View interfaces with Nexus" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Nexus" })).toBeNull();
  });
});

describe("the Plugins page in the quiet look", () => {
  beforeEach(() => {
    document.documentElement.dataset.lensTheme = "obsidian-deco";
    catalog = [...catalog, { pluginId: "lens.ext.build-queue", installationId: "b", name: "Build queue", version: "1", status: "active", dependencies: [], exports: [], discoveryDecision: "pending" }];
  });
  afterEach(() => { delete document.documentElement.dataset.lensTheme; });

  it("lists the plugins without the tools for making Lens, and puts what waits on top", async () => {
    render(<ExtensionsPage />);
    expect(await screen.findByRole("region", { name: "Reader asks for Documents" })).toBeTruthy();
    expect(screen.getAllByText("Documents").length).toBeGreaterThan(0);
    expect(screen.queryByText("Build queue")).toBeNull();
  });

  it("answers all that waits at once, and only what the other plugin has", async () => {
    render(<ExtensionsPage />);
    fireEvent.click(within(await screen.findByRole("region", { name: "Reader asks for Documents" })).getByRole("button", { name: "Don’t allow" }));
    await waitFor(() => expect(mocks.decide).toHaveBeenCalledWith({ callerPluginId: "example.consumer", pluginId: "example.provider", contract: "example.documents", version: 1, operations: ["read"], decision: "deny" }));
    expect(mocks.decide).toHaveBeenCalledTimes(1);
  });

  it("has one button for allowed and not allowed, on the page a link asked for", async () => {
    decisions = [{ pluginId: "example.provider", contract: "example.documents", version: 1, operation: "read", decision: "allow" }];
    act(() => openPluginAccessReview({ consumerId: "example.consumer", providerId: "example.provider" }, { returnOnBack: true }));
    render(<ExtensionsPage />);
    const button = (await screen.findAllByRole("switch", { name: "Read" }))[0];
    expect(button.textContent).toBe("Allowed");
    fireEvent.click(button);
    await waitFor(() => expect(mocks.decide).toHaveBeenLastCalledWith(expect.objectContaining({ pluginId: "example.provider", decision: "revoke" })));
    await waitFor(() => expect(screen.getAllByRole("switch", { name: "Read" })[0].textContent).toBe("Not allowed"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(mocks.back).toHaveBeenCalledTimes(1);
  });
});
