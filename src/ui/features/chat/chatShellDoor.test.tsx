// @vitest-environment jsdom
// story 3: the native chat's terminal door is in its composer (main design "Terminal door ·
// open Sender · Shell (already open: jumps to it)"), not a Shell pill in the chat's header row.
// A chat with no session yet opens the window's Main shell.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { SurfaceFrameContext, useSurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { bottomPaneLeaf, leafTabIds } from "@/ui/workbench/protocol";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { useChatContract } from "./chatContractContext";
import { ChatSurface } from "./ChatSurface";

vi.mock("@/stores/session/sessions", async (load) => {
  const actual = await load<typeof import("@/stores/session/sessions")>();
  const { createMockChatPort } = await import("@/ports/chat/mockChatPort");
  const port = createMockChatPort({ sessionId: null });
  return { ...actual, useChatPort: () => port };
});

vi.mock("@/ui/terminal/useLocalShellCwd", async (load) => ({
  ...await load<typeof import("@/ui/terminal/useLocalShellCwd")>(),
  useLocalShellCwd: () => ({ status: "ready", cwd: "/repo" }),
}));

// The real composer's door button is ComposerInput's; here only its contract matters.
vi.mock("./composer/Composer", () => ({
  Composer: () => {
    const door = useChatContract().core.composer.terminalDoor;
    return door ? (
      <button type="button" aria-label={door.label} data-door-kind={door.kind}
        disabled={Boolean(door.disabledReason)} onClick={() => door.onOpen()} />
    ) : null;
  },
}));

afterEach(cleanup);

it("a chat with no session opens (then jumps to) the Main shell from its composer door; the header has no Shell pill", () => {
  if (!globalThis.ResizeObserver) vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  let layout!: LayoutPort;
  let headerItems: readonly { id: string }[] | undefined;
  let chatId: string | undefined;
  function Capture() {
    layout = useLayoutPort();
    chatId ??= layout.state.regions.main.activeSurfaceId!;
    const chat = layout.state.surfaces[chatId]!;
    headerItems = useSurfaceHeaderDeclaration(chat.id)?.items;
    return (
      <SurfaceFrameContext.Provider value={{ key: chat.id, placement: "main", underAppHeader: false }}>
        <ChatSurface pane={surfaceToPane(chat, true)} paneId={chat.id} />
      </SurfaceFrameContext.Provider>
    );
  }
  render(
    <LensRuntimeProvider runtime={createTestRuntime()}>
      <WorkbenchEngineProvider><LayoutStoreProvider ephemeral><Capture /></LayoutStoreProvider></WorkbenchEngineProvider>
    </LensRuntimeProvider>,
  );
  expect(headerItems?.some((item) => item.id === "chat-tools") ?? false).toBe(false);
  const door = screen.getByRole("button", { name: "Open Main shell" });
  expect(door.getAttribute("data-door-kind")).toBe("shell");
  act(() => fireEvent.click(door));
  const bottom = bottomPaneLeaf(layout.state.regions.main.tree)!;
  expect(leafTabIds(bottom).map((id) => layout.state.surfaces[id]?.title)).toEqual(["Main shell"]);
  act(() => layout.focusSurface(chatId!));
  act(() => fireEvent.click(screen.getByRole("button", { name: "Go to Main shell" })));
  expect(leafTabIds(bottomPaneLeaf(layout.state.regions.main.tree)!)).toHaveLength(1);
  expect(layout.state.surfaces[layout.state.activeSurfaceId]?.title).toBe("Main shell");
});

it("the composer has no Shell door where Lens cannot start a shell", () => {
  vi.stubGlobal("lensElectron", { localShells: false });
  try {
    render(
      <LensRuntimeProvider runtime={createTestRuntime()}>
        <WorkbenchEngineProvider><LayoutStoreProvider ephemeral><ChatSurface /></LayoutStoreProvider></WorkbenchEngineProvider>
      </LensRuntimeProvider>,
    );
    expect(screen.queryByRole("button", { name: /shell/i })).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});
