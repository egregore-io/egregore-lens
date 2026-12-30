// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InteropManagementCatalogEntry, InteropPairDecision, PluginInteropOperation } from "@/plugin/interopTypes";
import { nativeSettingsRenderers, registerNativeSettingsContributions } from "../settings/nativeSettingsContributions";
import { getSettingsContributionById, listSettingsContributions } from "../settings/settingsContribution";
import { PluginAccess } from "./PluginAccess";

const mocks = vi.hoisted(() => ({
  catalog: vi.fn(), decisions: vi.fn(), decide: vi.fn(), decideDiscovery: vi.fn(),
  invoke: vi.fn(), manifest: vi.fn(),
}));
vi.mock("@/plugin/interop", () => ({ getPluginInteropManagement: () => mocks }));
vi.mock("@/plugin/registerManifestPlugins", () => ({ getRegisteredPluginManifest: mocks.manifest }));
vi.mock("@/stores/extensions", () => ({
  getRegisteredExtension: (id: string) => id === "example.provider" ? { Icon: () => <span data-testid="registered-logo" /> } : undefined,
}));

const operation = (id: string): PluginInteropOperation => ({
  id, title: id === "read" ? "Read document" : "Delete document", description: `${id} description`,
  effect: id === "read" ? "read" : "change", permission: { title: `${id} permission`, description: `${id} access` },
  inputSchema: { type: "object" }, outputSchema: { type: "object" }, handler: "frontend",
});
let catalog: InteropManagementCatalogEntry[];
let decisions: InteropPairDecision[];

function Page() {
  return <PluginAccess />;
}

beforeEach(() => {
  vi.clearAllMocks();
  catalog = [
    { pluginId: "example.consumer", installationId: "consumer-1", name: "Reader", version: "1", status: "active", exports: [], discoveryDecision: "pending",
      dependencies: [{ pluginId: "example.provider", contractId: "example.documents", majorVersion: 1, feature: "Document preview", reason: "Preview a selected document", required: false, operations: ["read"] }] },
    { pluginId: "example.provider", installationId: "provider-1", name: "Documents", version: "1", status: "active", dependencies: [], discoveryDecision: "pending",
      exports: [{ contractId: "example.documents", majorVersion: 1, title: "Document interface", operations: [operation("read"), operation("delete")] }] },
  ];
  decisions = [];
  mocks.catalog.mockImplementation(async () => ({ items: catalog, nextCursor: null }));
  mocks.decisions.mockImplementation(async () => ({ items: decisions, nextCursor: null }));
  mocks.decide.mockImplementation(async (request) => {
    decisions = request.operations.map((id: string) => ({ pluginId: request.pluginId, contract: request.contract, version: request.version, operation: id, decision: request.decision }));
  });
  mocks.decideDiscovery.mockImplementation(async (pluginId, decision) => {
    catalog = catalog.map((entry) => entry.pluginId === pluginId ? { ...entry, discoveryDecision: decision } : entry);
  });
  mocks.manifest.mockImplementation((id) => ({ capabilities: id === "example.consumer" ? ["plugins:discover", "plugins:invoke"] : [] }));
});
afterEach(cleanup);

describe("Plugin access leaves Settings", () => {
  it("registers no Settings > Plugins page; access lives in the Plugins marketplace page", () => {
    registerNativeSettingsContributions();
    expect(getSettingsContributionById("core.plugins")).toBeNull();
    expect(listSettingsContributions().some((entry) => entry.route.pageId === "plugins")).toBe(false);
    expect(nativeSettingsRenderers).not.toHaveProperty("plugins");
  });

  it("leaves no source that still routes plugin access into Settings", () => {
    const root = path.join(process.cwd(), "src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) files.push(full);
      }
    };
    walk(root);
    const offenders = files.filter((file) => {
      const text = readFileSync(file, "utf8");
      return /setSection\(\s*["']plugins["']\s*\)|pageId:\s*["']plugins["']|lens:\/\/settings\/plugins|PluginsSettings|core\.plugins/.test(text);
    }).map((file) => path.relative(root, file));
    expect(offenders).toEqual([]);
  });
});

describe("Plugins management", () => {
  async function openPair() {
    render(<Page />);
    const consumer = await screen.findByRole("region", { name: "Reader" });
    fireEvent.click(within(consumer).getByRole("button", { name: /view interfaces/i }));
    return screen.findByRole("region", { name: "Reader uses Documents" });
  }

  it("shows Uses, Used by, and the registered provider logo", async () => {
    render(<Page />);
    const consumer = await screen.findByRole("region", { name: "Reader" });
    expect(within(consumer).getByText("Uses")).toBeTruthy();
    expect(within(consumer).getByText("Documents")).toBeTruthy();
    const provider = screen.getByRole("region", { name: "Documents" });
    expect(within(provider).getByText("Used by")).toBeTruthy();
    expect(within(provider).getByText("Reader")).toBeTruthy();
    expect(screen.getAllByTestId("registered-logo").length).toBeGreaterThan(0);
  });

  it("shows one Uses relationship for two contracts with the same provider and retains both in details", async () => {
    catalog[0].dependencies.push({ ...catalog[0].dependencies[0], contractId: "example.search", feature: "Document search", operations: ["read"] });
    catalog[1].exports.push({ ...catalog[1].exports[0], contractId: "example.search", title: "Search interface" });
    render(<Page />);
    const consumer = await screen.findByRole("region", { name: "Reader" });
    const links = within(consumer).getAllByRole("button", { name: "View interfaces with Documents" });
    expect(links).toHaveLength(1);
    expect(within(consumer).getAllByText("Documents")).toHaveLength(1);
    fireEvent.click(links[0]);
    const pair = await screen.findByRole("region", { name: "Reader uses Documents" });
    expect(within(pair).getByRole("region", { name: "Document interface version 1" })).toBeTruthy();
    expect(within(pair).getByRole("region", { name: "Search interface version 1" })).toBeTruthy();
  });

  it("deduplicates missing and selectable providers while keeping unmatched choices visible", async () => {
    catalog[0].dependencies.push(
      { ...catalog[0].dependencies[0], contractId: "example.search", pluginId: "example.missing", provider: undefined },
      { ...catalog[0].dependencies[0], contractId: "example.other", pluginId: "example.missing", provider: undefined },
      { ...catalog[0].dependencies[0], pluginId: undefined, provider: "select" },
      { ...catalog[0].dependencies[0], pluginId: undefined, provider: "select", contractId: "example.unmatched" },
    );
    render(<Page />);
    const consumer = await screen.findByRole("region", { name: "Reader" });
    expect(within(consumer).getAllByRole("button", { name: "View interfaces with Documents" })).toHaveLength(1);
    expect(within(consumer).getAllByRole("button", { name: "View interfaces with Plugin without a name" })).toHaveLength(1);
    expect(within(consumer).getByText("Choose a provider")).toBeTruthy();
    expect(within(consumer).getByText("No matching providers for example.unmatched v1.")).toBeTruthy();
  });

  it("opens a separate pair view with only requested operations and returns to its origin", async () => {
    const pair = await openPair();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(pair).getByText("Read document")).toBeTruthy();
    expect(within(pair).queryByText("Delete document")).toBeNull();
    expect(within(pair).getByText("Document preview")).toBeTruthy();
    expect(within(pair).getByText("Preview a selected document")).toBeTruthy();
    expect(within(pair).getByText(/optional/i)).toBeTruthy();
    expect(within(pair).getByText("Pending")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to plugins" }));
    await waitFor(() => expect(screen.getByRole("region", { name: "Reader" })).toBeTruthy());
    expect(document.activeElement?.textContent).toContain("View interfaces");
  });

  it("persists exact operation decisions without invoking and displays revoke distinctly", async () => {
    const pair = await openPair();
    fireEvent.click(within(pair).getByRole("button", { name: "Allow Read document" }));
    await waitFor(() => expect(mocks.decide).toHaveBeenCalledWith({ callerPluginId: "example.consumer", pluginId: "example.provider", contract: "example.documents", version: 1, operations: ["read"], decision: "allow" }));
    await within(pair).findByText("Allowed");
    fireEvent.click(within(pair).getByRole("button", { name: "Revoke Read document" }));
    await within(pair).findByText("Revoked");
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("keeps discovery separate and offers it only for a declaring consumer", async () => {
    render(<Page />);
    const consumer = await screen.findByRole("region", { name: "Reader" });
    expect(within(consumer).getByText("Plugin discovery")).toBeTruthy();
    expect(within(screen.getByRole("region", { name: "Documents" })).queryByText("Plugin discovery")).toBeNull();
    fireEvent.click(within(consumer).getByRole("button", { name: "Allow discovery for Reader" }));
    await waitFor(() => expect(mocks.decideDiscovery).toHaveBeenCalledWith("example.consumer", "allow"));
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("does not claim an inactive provider is available and keeps unknown operations visible", async () => {
    catalog[1].status = "inactive";
    catalog[0].dependencies[0].operations.push("unknown");
    const pair = await openPair();
    expect(within(pair).getByText("Provider inactive")).toBeTruthy();
    expect(within(pair).getByText("Open Documents through its normal Lens UI first. Allowing access does not activate it.")).toBeTruthy();
    expect(within(pair).getByText("Unknown operation")).toBeTruthy();
    expect((within(pair).getByRole("button", { name: "Allow Unknown" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows a missing provider and version mismatch without hiding declared requests", async () => {
    catalog[1].exports[0].majorVersion = 2;
    const pair = await openPair();
    expect(within(pair).getByText("Version mismatch")).toBeTruthy();
    cleanup();
    catalog.pop();
    render(<Page />);
    fireEvent.click(within(await screen.findByRole("region", { name: "Reader" })).getByRole("button", { name: /view interfaces/i }));
    expect(await screen.findByText("Provider missing")).toBeTruthy();
    expect(screen.getByText("Read")).toBeTruthy();
  });

  it("lists matching selectable providers and requires a separate decision for the chosen pair", async () => {
    catalog[0].dependencies[0] = { ...catalog[0].dependencies[0], pluginId: undefined, provider: "select" };
    catalog.push({ ...catalog[1], pluginId: "example.other", installationId: "other-1", name: "Other documents" });
    render(<Page />);
    const consumer = await screen.findByRole("region", { name: "Reader" });
    expect(within(consumer).getByText("Choose a provider")).toBeTruthy();
    fireEvent.click(within(consumer).getByRole("button", { name: "View interfaces with Other documents" }));
    const pair = await screen.findByRole("region", { name: "Reader uses Other documents" });
    fireEvent.click(within(pair).getByRole("button", { name: "Allow Read document" }));
    await waitFor(() => expect(mocks.decide).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "example.other" })));
  });

  it("shows host denials distinctly from pending and never replaces a failed decision with optimistic access", async () => {
    decisions = [{ pluginId: "example.provider", contract: "example.documents", version: 1, operation: "read", decision: "deny" }];
    const pair = await openPair();
    await within(pair).findByText("Denied");
    mocks.decide.mockRejectedValueOnce(new Error("private provider detail"));
    fireEvent.click(within(pair).getByRole("button", { name: "Allow Read document" }));
    expect(await within(pair).findByRole("alert")).toHaveProperty("textContent", expect.stringContaining("Could not save access"));
    expect(within(pair).queryByText("Allowed")).toBeNull();
    expect(within(pair).queryByText("private provider detail")).toBeNull();
  });

  it("renders every host catalog page and recovers from a failed initial read", async () => {
    mocks.catalog.mockRejectedValueOnce(new Error("host unavailable"));
    render(<Page />);
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "Plugin access is unavailable. Try again.");
    mocks.catalog.mockImplementation(async ({ cursor }) => cursor ? { items: [catalog[1]], nextCursor: null } : { items: [catalog[0]], nextCursor: "next" });
    fireEvent.click(screen.getByRole("button", { name: "Refresh plugins" }));
    await screen.findByRole("region", { name: "Documents" });
    expect(mocks.catalog).toHaveBeenCalledWith({ cursor: "next" });
  });

  it("does not offer operation decisions before the host access read completes", async () => {
    let resolveDecisions!: (value: { items: InteropPairDecision[]; nextCursor: null }) => void;
    mocks.decisions.mockImplementationOnce(() => new Promise((resolve) => { resolveDecisions = resolve; }));
    const pair = await openPair();
    const allow = within(pair).getByRole("button", { name: "Allow Read document" }) as HTMLButtonElement;
    expect(allow.disabled).toBe(true);
    expect(within(pair).queryByText("Pending")).toBeNull();
    fireEvent.click(allow);
    expect(mocks.decide).not.toHaveBeenCalled();
    resolveDecisions({ items: [], nextCursor: null });
    await waitFor(() => expect(allow.disabled).toBe(false));
  });

  it("shows unavailable access rather than fabricated pending after a failed host decision read", async () => {
    mocks.decisions.mockRejectedValueOnce(new Error("host unavailable"));
    const pair = await openPair();
    await within(pair).findByRole("alert");
    expect(within(pair).queryByText("Pending")).toBeNull();
    expect(within(pair).getByText("Access unavailable")).toBeTruthy();
    for (const action of ["Allow", "Deny", "Revoke"]) {
      expect((within(pair).getByRole("button", { name: `${action} Read document` }) as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.click(within(pair).getByRole("button", { name: "Refresh access" }));
    await within(pair).findByText("Pending");
    expect((within(pair).getByRole("button", { name: "Allow Read document" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
