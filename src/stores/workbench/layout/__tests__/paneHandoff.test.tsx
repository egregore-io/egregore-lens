// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { startTransition } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider, useSurfaceInstanceStateContract } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "../layoutStore";
import { RegionErrorBoundary } from "@/ui/workbench/layout/RegionErrorBoundary";
import { treeLeaves, leafTabIds, surfaceOpenInputFromInstance, type SurfaceOpenInput } from "@/ui/workbench/protocol";

afterEach(cleanup);
const chat = (i: number): SurfaceOpenInput => ({
  kind: "extension", extensionId: "lens.nexus", extensionSurfaceId: "nexus-conversation", title: "Chat " + i,
  chatBinding: { resolverId: "lens.nexus.conversation",
    target: { mode: "session", gatewayUrl: "ws://gw", agentId: "a-" + i, sessionId: "s-" + i } },
});

function Pane({ id }: { id: string }) {
  useSurfaceInstanceStateContract(id);
  return <output>{id}</output>;
}

it("hands off chat tabs without a render of a disposed surface", () => {
  const ports: Record<string, ReturnType<typeof useLayoutPort>> = {};
  const errors: string[] = [];
  function Layout({ name }: { name: string }) {
    const port = useLayoutPort();
    ports[name] = port;
    return Object.keys(port.state.surfaces).map(id =>
      <RegionErrorBoundary key={id} label={id}><Pane id={id} /></RegionErrorBoundary>);
  }
  const onError = (event: ErrorEvent) => { errors.push(event.message); };
  const onRejection = (event: PromiseRejectionEvent) => { errors.push(String(event.reason)); };
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  const runtime = createTestRuntime();
  try {
    const view = render(<LensRuntimeProvider runtime={runtime}>
      {["main", "popup"].map(name => <WorkbenchEngineProvider key={name}>
        <LayoutStoreProvider ephemeral windowId={name}><Layout name={name} /></LayoutStoreProvider>
      </WorkbenchEngineProvider>)}
    </LensRuntimeProvider>);
    function transfer(id: string, from: string, to: string) {
      const input = surfaceOpenInputFromInstance(ports[from].state.surfaces[id]!);
      act(() => startTransition(() => {
        ports[to].adoptTabs!([{ ...input, surfaceId: id }]);
        ports[from].releaseTabs!([id]);
      }));
      expect(ports[from].state.surfaces[id]).toBeUndefined();
      expect(ports[to].state.surfaces[id]?.id).toBe(id);
      expect(view.getAllByText(id)).toHaveLength(1);
    }
    for (let i = 0; i < 40; i++) {
      let opened = "";
      act(() => startTransition(() => { opened = ports.main.openTab!(chat(i))!; }));
      expect(view.getByText(opened)).toBeTruthy();
      expect(errors).toEqual([]);
      act(() => { ports.main.openTab!(chat(100 + i), { asTab: true }); });
      const leaf = treeLeaves(ports.main.state.regions.main.tree).find(tile => leafTabIds(tile).includes(opened))!;
      act(() => { ports.main.moveTab!(opened, { kind: "split", edge: "right", leafId: leaf.id }); });
      transfer(opened, "main", "popup");
      transfer(opened, "popup", "main");
      act(() => { ports.main.closeSurface(opened); });
      expect(view.queryByRole("alert")).toBeNull();
      expect(errors).toEqual([]);
    }
  } finally {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  }
});

it("remounts only the failed pane when Open again is pressed", () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const expected = (event: ErrorEvent) => {
    if (event.error?.message === "test failure") event.preventDefault();
  };
  window.addEventListener("error", expected);
  let broken = true;
  function Body() {
    if (broken) throw new Error("test failure");
    return <p>Recovered</p>;
  }
  try {
    const view = render(<><input aria-label="Other pane" /><RegionErrorBoundary><Body /></RegionErrorBoundary></>);
    const input = view.getByLabelText("Other pane") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "still editing" } });
    broken = false;
    fireEvent.click(view.getByRole("button", { name: "Open again" }));
    expect(view.getByText("Recovered")).toBeTruthy();
    expect(view.getByLabelText("Other pane")).toBe(input);
    expect(input.value).toBe("still editing");
  } finally {
    window.removeEventListener("error", expected);
    log.mockRestore();
  }
});
