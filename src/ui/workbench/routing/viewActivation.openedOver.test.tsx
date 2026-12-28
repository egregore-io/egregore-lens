// @vitest-environment jsdom
// Opening something over Settings ends Settings: the tabs of before come back, and a note left on disk never replaces newer ones.
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTestRuntime, installLensRuntime, LensRuntimeProvider, type LensRuntimeContract } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { serializeLayout } from "@/stores/workbench/layout/persistence";
import { requestWorkbenchViewActivation, useWorkbenchViewActivationEvents } from "@/ui/workbench/routing/viewActivation";
import { registerDefaultWorkbenchViews } from "@/ui/workbench/views/register";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";

const NOTE = "lens.view-restore.v1";
let runtime: LensRuntimeContract;
let port: ReturnType<typeof useLayoutPort>;

function Harness({ settled }: { settled: boolean }) {
  port = useLayoutPort();
  return settled ? <Views /> : null;
}
function Views() {
  useWorkbenchViewActivationEvents();
  return null;
}
const page = (settled: boolean) => (
  <LensRuntimeProvider runtime={runtime}><WorkbenchEngineProvider><WindowStoreProvider><SessionStoreProvider><LayoutStoreProvider ephemeral>
    <Harness settled={settled} />
  </LayoutStoreProvider></SessionStoreProvider></WindowStoreProvider></WorkbenchEngineProvider></LensRuntimeProvider>
);
const now = () => port.getState?.() ?? port.state;
const titles = () => Object.values(now().surfaces).filter(({ regionAffinity }) => regionAffinity === "main").map(({ title }) => title);
const chat = (title: string) => ({ kind: "chat" as const, title, regionAffinity: "main" as const, navProvenance: markNavDriven("reconcile") });
const inFront = () => now().surfaces[now().regions.main.activeSurfaceId ?? ""]?.title;

beforeEach(() => {
  localStorage.clear();
  registerDefaultWorkbenchViews();
  runtime = createTestRuntime({});
  installLensRuntime(runtime);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});

// First in the file: only then has this window not seen Settings yet.
it("leaves the tabs of now alone when only an old note of Settings is there", () => {
  const { rerender } = render(page(false));
  act(() => port.replaceRegionSurface("main", chat("Older chat")));
  localStorage.setItem(NOTE, JSON.stringify({ viewId: "settings", layout: serializeLayout(now()), leftPaneContributions: [] }));
  act(() => port.replaceRegionSurface("main", chat("Chat of now")));
  rerender(page(true));
  expect(inFront()).toBe("Chat of now");
  expect(titles()).not.toContain("Older chat");
  expect(localStorage.getItem(NOTE)).toBeNull();
});

it("keeps the tab of before when a new chat is opened over Settings", () => {
  render(page(true));
  act(() => port.replaceRegionSurface("main", chat("Chat of before")));
  act(() => requestWorkbenchViewActivation("settings"));
  expect(titles()).not.toContain("Chat of before");
  act(() => port.replaceRegionSurface("main", chat("New chat")));
  expect(inFront()).toBe("New chat");
  expect(titles()).toContain("Chat of before");
  expect(localStorage.getItem(NOTE)).toBeNull();
});
