// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LayoutPort, SessionMeta } from "@/ports";
import { LensRuntimeProvider, createTestRuntime, type LensRuntimeContract } from "@/runtime";
import { useSessionStore as useSessionSliceStore } from "@/stores/session/store/sessionStore";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { markOperatorSessionShellStarted } from "@/ui/scaffolds/shell/openFloatingShell";
import { selectedOperatorShellSession } from "@/ui/scaffolds/shell/operatorSessionSelection";
import {
  SurfaceFrameContext,
  useSurfaceHeaderDeclaration,
} from "@/ui/workbench/frame/surfaceHeader";
import type { ChatContract } from "@/ui/workbench/contracts";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { ChatSurface } from "./ChatSurface";

vi.mock("@/stores/session/sessions", async (load) => {
  const actual = await load<typeof import("@/stores/session/sessions")>();
  const { createMockChatPort } = await import("@/ports/chat/mockChatPort");
  const primary = createMockChatPort({ sessionId: "native-main" });
  return { ...actual, useChatPort: () => primary };
});

vi.mock("./composer/Composer", () => ({
  Composer: () => <div data-testid="composer" />,
}));

// JSDOM has no viewport measurements. The real ChatPanel still owns the
// Run scope and the actual ChatTurn/Markdown controls render the PACT row.
vi.mock("./lens-copilot", async (load) => {
  const api = await load<typeof import("./lens-copilot")>();
  const { ChatTurn } = await import("./rows/ChatTurn");
  return {
    ...api,
    LensChatHistory: ({ contract }: { contract: ChatContract }) => (
      <>{contract.core.transcript.messages.map((row) => (
        <ChatTurn key={row.id} role={row.role} content={row.content} metadata={{ markdownSettled: true }} />
      ))}</>
    ),
  };
});

afterEach(() => {
  cleanup();
  useSessionSliceStore.setState({ currentSessionId: null, sessions: {} });
  vi.unstubAllGlobals();
});

function session(id: string, project_id: string): SessionMeta {
  return {
    id, title: id, project_id, provider: "egregore", scaffolds: [],
    created_at: 0, updated_at: 0, is_current: id === "native-main",
  };
}

function folder(project_id: string, path: string) {
  return {
    project: { id: project_id },
    resources: [{
      id: path, project_id, kind: "folder", role: "source", trust_level: "trusted",
      label: path, path, uri: `file://${path}`, metadata: {}, created_at: 0, updated_at: 0,
    }],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it("binds a real secondary native Run to its own session and project, not the selected main project", async () => {
  const main = session("native-main", "main-project");
  const bound = session("native-bound", "bound-project");
  useSessionSliceStore.setState({
    currentSessionId: main.id,
    sessions: { [main.id]: { id: main.id, meta: main } } as never,
  });
  const admitRoster = deferred<{ sessions: SessionMeta[] }>();
  const findBoundFolder = deferred<ReturnType<typeof folder>>();
  const get = vi.fn((projectId: string) => projectId === bound.project_id
    ? findBoundFolder.promise
    : Promise.resolve(folder(main.project_id!, "/different-main-folder")));
  const approve = vi.fn();
  const stage = vi.fn();
  const prepare = vi.fn();
  vi.stubGlobal("lensElectron", {
    on: () => () => {},
    terminalApproveRun: approve, terminalStageRun: stage, terminalPrepareSessionShell: prepare,
  });
  if (!globalThis.ResizeObserver) vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const runtime = createTestRuntime({
    projects: { get } as unknown as LensRuntimeContract["projects"],
    sessions: {
      list: () => admitRoster.promise,
      getPactStream: async () => ({
        schema: "pact.stream.v1",
        session_id: bound.id,
        branch_id: "main",
        surface: "chat",
        direction: "before",
        head: { root_id: "root", revision: 1 },
        anchor: {},
        cursors: { before: null, after: null },
        rows: [{
          row_id: "bound-fence", seq: 1, kind: "message",
          payload: { message: {
            id: "bound-fence", role: "assistant", content: "```bash\nprintf native-bound\n```", timestamp: 1,
          } },
          created_at_ms: 1, updated_at_ms: 1,
        }],
        has_before: false,
        has_after: false,
      }),
    } as unknown as LensRuntimeContract["sessions"],
  });

  let layout!: LayoutPort;
  let paneId = "";
  function Capture() {
    layout = useLayoutPort();
    const surface = layout.state.surfaces[paneId];
    const mainSurface = layout.state.surfaces[layout.state.regions.main.activeSurfaceId!];
    const declaration = useSurfaceHeaderDeclaration(paneId);
    return surface ? <>
      <SurfaceFrameContext.Provider value={{ key: mainSurface.id, placement: "main", underAppHeader: true }}>
        <ChatSurface pane={surfaceToPane(mainSurface, true)} paneId={mainSurface.id} />
      </SurfaceFrameContext.Provider>
      <SurfaceFrameContext.Provider value={{ key: paneId, placement: "rail", underAppHeader: false }}>
        <ChatSurface pane={surfaceToPane(surface, true)} paneId={paneId} />
      </SurfaceFrameContext.Provider>
      {declaration?.items?.find((item) => item.id === "chat-tools")?.content}
    </> : null;
  }

  render(<LensRuntimeProvider runtime={runtime}>
    <WorkbenchEngineProvider><LayoutStoreProvider ephemeral><Capture /></LayoutStoreProvider></WorkbenchEngineProvider>
  </LensRuntimeProvider>);
  act(() => {
    paneId = layout.openSurface({
      kind: "chat",
      title: "Bound native",
      regionAffinity: "right",
      sessionId: bound.id,
      chatBinding: { resolverId: "egregore.session", target: { sessionId: bound.id } },
    });
  });
  await screen.findByRole("button", { name: "Copy" });
  const header = screen.getByRole<HTMLButtonElement>("button", { name: "Open Shell" });
  expect(header.disabled).toBe(true);
  fireEvent.click(header);
  expect(layout.state.regions.bottom.mode).not.toBe("open");

  await act(async () => admitRoster.resolve({ sessions: [main, bound] }));
  const run = await screen.findByRole<HTMLButtonElement>("button", { name: "Run" });
  await waitFor(() => expect(get).toHaveBeenCalledWith("bound-project"));
  expect(run.disabled).toBe(true);
  await act(async () => findBoundFolder.resolve(folder("bound-project", "/own-native-folder")));
  await waitFor(() => expect(run.disabled).toBe(false));
  const sessionKey = encodeURIComponent(JSON.stringify(["native", bound.id]));
  expect(selectedOperatorShellSession(layout)?.sessionKey).toBe(sessionKey);
  // Keep the trusted-click boundary: JSDOM dispatch is not operator input.
  fireEvent.click(run);
  expect(prepare).not.toHaveBeenCalled();
  expect(approve).not.toHaveBeenCalled();
  expect(stage).not.toHaveBeenCalled();

  // Seed a successful native preparation without simulating trusted Run.
  const mainId = layout.state.regions.main.activeSurfaceId!;
  act(() => {
    markOperatorSessionShellStarted(layout, { sessionKey });
    layout.focusSurface(mainId);
    layout.focusSurface(paneId);
  });
  expect(header.disabled).toBe(false);
  fireEvent.click(header);
  const terminalKeys = () => Object.values(layout.state.surfaces)
    .flatMap((surface) => surface.terminalBinding?.endpoint.endpointId ?? []);
  expect(terminalKeys()).toEqual([`local-session-shell:${sessionKey}`]);
  expect(layout.state.regions.bottom.mode).toBe("open");

  act(() => layout.focusSurface(mainId));
  expect(terminalKeys()).toEqual([]);
  act(() => layout.focusSurface(paneId));
  expect(terminalKeys()).toEqual([`local-session-shell:${sessionKey}`]);
  expect(layout.state.activeSurfaceId).toBe(paneId);
  expect(prepare).not.toHaveBeenCalled();
});
