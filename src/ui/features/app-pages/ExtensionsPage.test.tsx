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

describe("the Plugins page", () => {
  beforeEach(() => {
    catalog = [...catalog, { pluginId: "lens.ext.build-queue", installationId: "b", name: "Build queue", version: "1", status: "active", dependencies: [], exports: [], discoveryDecision: "pending" }];
  });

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
    await waitFor(() => expect(screen.getAllByRole("switch", { name: "Read" })[0].textContent).toBe("Taken back"));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(mocks.back).toHaveBeenCalledTimes(1);
  });

  const review = (providerId = "example.provider") => {
    act(() => openPluginAccessReview({ consumerId: "example.consumer", providerId }, { returnOnBack: true }));
    render(<ExtensionsPage />);
  };
  const group = async (title: string) => (await screen.findByRole("heading", { name: title })).closest<HTMLElement>("section")!;

  it("says what a plugin wants it for, what it does, in which version, and whether it needs it", async () => {
    catalog[0].dependencies[1] = { ...catalog[0].dependencies[1], required: true };
    review();
    const documents = within(await group("With Documents"));
    expect(documents.getByText("Document preview")).toBeTruthy();
    expect(documents.getByText("Preview a document")).toBeTruthy();
    expect(documents.getByText("Optional · Version 1")).toBeTruthy();
    expect(documents.getByText("Required · Any plugin that has it · Version 1")).toBeTruthy();
    expect(documents.getByText("Read Only reads.")).toBeTruthy();
    expect(documents.getAllByRole("button", { name: "Allow: Read" })).toHaveLength(1);
  });

  it("keeps a request that no plugin here can answer, and offers nothing to allow", async () => {
    catalog = [{ ...catalog[0], dependencies: [
      { contractId: "example.unmatched", majorVersion: 3, provider: "select", feature: "Print", reason: "Print a page", required: true, operations: ["print_page"] },
    ] }];
    review();
    const nobody = within(await group("With a plugin you don’t have"));
    expect(nobody.getByText("Print a page")).toBeTruthy();
    expect(nobody.getByText("Print page")).toBeTruthy();
    expect(nobody.getAllByText("No plugin here offers this yet.").length).toBeGreaterThan(0);
    const undecided = nobody.getByRole("switch", { name: "Print page" }) as HTMLButtonElement;
    expect(undecided.textContent).toBe("Not decided");
    expect(undecided.disabled).toBe(true);
    cleanup();
    act(() => { resetPluginAccessStateForTests(); openPluginAccessArea(); });
    render(<ExtensionsPage />);
    expect(await screen.findByRole("heading", { name: "Reader with a plugin you don’t have" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Reader/ })).toBeNull();
  });

  it("names a plugin that is missing, does not run, or has another version", async () => {
    const own = { ...catalog[0], dependencies: [catalog[0].dependencies[0]] };
    const [, provider] = catalog;
    catalog = [own, { ...provider, status: "inactive" }];
    review();
    expect(await screen.findByText("Documents is not running. Open it first: allowing something does not start it.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Allow: Read" }) as HTMLButtonElement).disabled).toBe(false);
    cleanup();
    catalog = [own, { ...provider, exports: [{ ...provider.exports[0], majorVersion: 2 }] }];
    review();
    expect(await screen.findByText("Documents has another version of this.")).toBeTruthy();
    expect((screen.getByRole("switch", { name: "Read" }) as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    catalog = [own];
    review();
    expect((await screen.findAllByText(/is not installed\.$/)).length).toBeGreaterThan(0);
  });

  it("asks for each plugin that could answer on its own", async () => {
    catalog[0].dependencies = [catalog[0].dependencies[1]];
    catalog[2].exports = catalog[1].exports;
    review("example.mirror");
    expect(await group("With Documents")).toBeTruthy();
    fireEvent.click(within(await group("With Mirror")).getByRole("button", { name: "Allow: Read" }));
    await waitFor(() => expect(mocks.decide).toHaveBeenCalledTimes(1));
    expect(mocks.decide).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "example.mirror", operations: ["read"], decision: "allow" }));
  });

  it("leads to the pair a link asked for, also the second one, and again when it is pressed again", async () => {
    catalog[0].dependencies = [catalog[0].dependencies[1]];
    catalog[2].exports = catalog[1].exports;
    // What was read stays while the page is open, so the page of the link is drawn at once.
    render(<ExtensionsPage />);
    await screen.findByRole("region", { name: "Reader asks for Documents" });
    const went: string[] = [];
    const real = { scrollTo: Element.prototype.scrollTo, scrollIntoView: Element.prototype.scrollIntoView };
    Element.prototype.scrollTo = function () { went.push("top"); } as never;
    Element.prototype.scrollIntoView = function (this: HTMLElement) { went.push(this.dataset.askedOf ?? "?"); } as never;
    try {
      const ask = () => act(() => openPluginAccessReview({ consumerId: "example.consumer", providerId: "example.mirror" }));
      ask();
      await waitFor(() => expect(went.at(-1)).toBe("example.mirror"));
      went.length = 0;
      ask();
      await waitFor(() => expect(went.at(-1)).toBe("example.mirror"));
    } finally {
      Object.assign(Element.prototype, real);
    }
  });

  it("tells refused from taken back, and never shows an answer that was not saved", async () => {
    decisions = [{ pluginId: "example.provider", contract: "example.documents", version: 1, operation: "read", decision: "deny" }];
    review();
    const read = () => screen.getAllByRole("switch", { name: "Read" })[0];
    await waitFor(() => expect(read().textContent).toBe("Not allowed"));
    mocks.decide.mockRejectedValueOnce(new Error("private provider detail"));
    fireEvent.click(read());
    expect((await screen.findByRole("alert")).textContent).toContain("This could not be saved. Try again.");
    expect(read().textContent).toBe("Not allowed");
    expect(screen.queryByText(/private provider detail/)).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("decides nothing on what it could not read, and claims nothing about it", async () => {
    mocks.catalog.mockRejectedValueOnce(new Error("host unavailable"));
    act(() => openPluginAccessArea());
    render(<ExtensionsPage />);
    expect((await screen.findByRole("alert")).textContent).toContain("Lens can’t say right now what plugins may do.");
    expect(screen.queryByRole("heading", { name: "Nothing to decide" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const allow = (await screen.findAllByRole("button", { name: "Allow: Read" }))[0] as HTMLButtonElement;
    await waitFor(() => expect(allow.disabled).toBe(false));
    mocks.catalog.mockRejectedValueOnce(new Error("host unavailable"));
    fireEvent.click(allow);
    await screen.findByRole("alert");
    for (const button of screen.queryAllByRole("button", { name: "Allow: Read" })) expect((button as HTMLButtonElement).disabled).toBe(true);
  });
});
