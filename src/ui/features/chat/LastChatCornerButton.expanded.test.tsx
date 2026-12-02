// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { createDefaultLayout, createIdFactory, openSurface } from "@/ui/workbench/protocol";
import { LastChatCornerButton } from "./LastChatCornerButton";

// v23 B-099 / A-018: the corner chat trigger stays hidden while any pane is expanded.

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("has no corner sensor while a pane is expanded, and gets it back on restore", () => {
  const ids = createIdFactory();
  const opened = openSurface(createDefaultLayout(ids), { kind: "logs", title: "Logs", regionAffinity: "right", placement: "tab" }, ids);
  let layout!: ReturnType<typeof useLayoutPort>;
  function Harness() {
    layout = useLayoutPort();
    return <LastChatCornerButton chatTitle="rover" onOpen={() => {}} />;
  }
  const view = render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={opened.state}>
          <Harness />
        </LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  expect(view.container.querySelector(".lens-corner-chat-sensor")).not.toBeNull();
  act(() => layout.maximizeSurface(opened.surfaceId));
  expect(view.container.querySelector(".lens-corner-chat-sensor")).toBeNull();
  act(() => layout.restoreMaximizedSurface());
  expect(view.container.querySelector(".lens-corner-chat-sensor")).not.toBeNull();
});
