// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { createDefaultLayout, createIdFactory, getPaneContribution, openTab, type SurfaceInstance } from "@/ui/workbench/protocol";
import { listPanePickerContributions } from "@/ui/workbench/protocol/panePickerContribution";
import { TiledLayout } from "@/ui/workbench/layout/TiledLayout";
import { MobileHeader } from "@/ui/workbench/chrome/MobileHeader";
import { surfaceToPane } from "../surfacePaneBridge";
import "@/ui/scaffolds";

const { to } = vi.hoisted(() => ({ to: vi.fn() }));
vi.mock("@/lib/buildFeatures", () => ({ egregoreChatEnabled: false, paneSplittingEnabled: true }));
vi.mock("@/stores/workbench/navigation/NavigationProvider", async load => ({
  ...await load<typeof import("@/stores/workbench/navigation/NavigationProvider")>(),
  useNavigation: () => ({ to }),
  useNavigationOptional: () => ({ to }), useNavigationOnPress: () => ({ to }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.lensMobile;
});

it("omits the native Side chat card and model controls but keeps workspace tools", () => {
  const entries = listPanePickerContributions().map(item => item.id);
  expect(entries).toContain("core.files");
  expect(entries).not.toContain("core.side-chat");
  expect(getPaneContribution("chat")?.HeaderRightControls).toBeUndefined();
});

it.each(["desktop", "phone"])("shows a workspace landing for a restored native chat on %s without changing saved identity", device => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  if (device === "phone") {
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  }
  const ids = createIdFactory();
  const state = createDefaultLayout(ids);
  const root = state.regions.main.activeSurfaceId!;
  state.surfaces[root] = { ...state.surfaces[root]!, sessionId: "saved", title: "Private session" };
  const { state: layout } = openTab(state, {
    kind: "extension", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation",
    presentation: "chat", title: "River",
  }, ids, { target: "current" });

  function Workbench() {
    const port = useLayoutPort();
    return <>
      {device === "phone" && <MobileHeader />}
      <TiledLayout port={port} renderSurface={surface => {
        if (surface.kind === "extension") return <div>Conversation with {surface.title}</div>;
        const pane = surfaceToPane(surface, true);
        const Render = getPaneContribution(pane.componentId!)!.Render;
        return <Render pane={pane} paneId={pane.id} active slot={pane.slot} />;
      }} />
    </>;
  }
  const { container } = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={layout}><Workbench /></LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  expect(screen.getByText("Conversation with River")).toBeTruthy();
  expect(container.textContent).not.toContain("Private session");
  if (device === "phone") {
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.click(screen.getByRole("button", { name: "Open tabs" }));
  }
  const tabs = device === "phone" ? ".lens-phone-tabs button" : "[role=tab]";
  const landing = Array.from(document.querySelectorAll(tabs)).find(tab => tab.textContent === "Workspace");
  expect(landing).toBeTruthy();
  fireEvent.click(landing!);
  fireEvent.click(screen.getByRole("button", { name: "Open Projects Center" }));
  expect(to).toHaveBeenCalledWith(expect.objectContaining({ kind: "extension-surface", extensionSurfaceId: "projects-dashboard" }));
  expect(state.surfaces[root]).toMatchObject({ kind: "chat", sessionId: "saved", title: "Private session" });
});

it.each([
  { kind: "chat" },
  { kind: "auxiliary" },
  { kind: "page", params: { contributionId: "session_brief" } },
  { kind: "page" },
] as const)("does not expose a restored native $kind through the pane bridge", source => {
  const saved: SurfaceInstance = {
    ...source, id: "restored", title: "Private session", sessionId: "saved",
    regionAffinity: "right", closePolicy: "close-leaf",
  };
  const pane = surfaceToPane(saved, true);
  expect(pane).toMatchObject({ id: saved.id, kind: "page", title: "Workspace" });
  expect(pane.sessionId).toBeUndefined();
});
