// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { LayoutPort, SessionMeta } from "@/ports";
import type { TerminalShellPreparation, TerminalShellPreparationDecision } from "@/types/electron";
import { LensRuntimeProvider, createTestRuntime, type LensRuntimeContract } from "@/runtime";
import { useGlobalAguiBridge } from "@/stores/session/sessions/runtime/useGlobalAguiBridge";
import { useSessionStore as useSessionSliceStore } from "@/stores/session/store/sessionStore";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { openChatOperatorShell, selectedOperatorShellSession } from "@/ui/scaffolds/shell/operatorSessionSelection";
import { SurfaceFrameContext } from "@/ui/workbench/frame/surfaceHeader";
import type { ChatContract } from "@/ui/workbench/contracts";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import { useChatContract } from "./chatContractContext";
import { ChatSurface } from "./ChatSurface";

vi.mock("@/stores/session/sessions", async (load) => {
  const actual = await load<typeof import("@/stores/session/sessions")>();
  const { createMockChatPort } = await import("@/ports/chat/mockChatPort");
  const primary = createMockChatPort({ sessionId: "native-main" });
  return { ...actual, useChatPort: () => primary };
});

// T-910 story 3: the session's terminal door is in its composer (it was the
// "chat-tools" Shell pill in the header row). Only the door's contract matters here.
vi.mock("./composer/Composer", () => ({
  Composer: () => {
    const door = useChatContract().core.composer.terminalDoor;
    return door ? (
      <button type="button" aria-label={door.label} disabled={Boolean(door.disabledReason)}
        onClick={(event) => door.onOpen({ trusted: event.nativeEvent.isTrusted })} />
    ) : <div data-testid="composer" />;
  },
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

it.each(["warm", "cold"] as const)("uses the current native project across a global AG-UI reassignment (%s Shell)", async (kind) => {
  const main = session("native-main", "main-project");
  const bound = session("native-bound", "bound-project");
  useSessionSliceStore.setState({
    currentSessionId: main.id,
    sessions: { [main.id]: { id: main.id, meta: main } } as never,
  });
  const admitRoster = deferred<{ sessions: SessionMeta[] }>();
  const oldRoster = deferred<{ sessions: SessionMeta[] }>();
  const reassignedRoster = deferred<{ sessions: SessionMeta[] }>();
  const list = vi.fn()
    .mockReturnValueOnce(admitRoster.promise)
    .mockReturnValueOnce(oldRoster.promise)
    .mockReturnValueOnce(reassignedRoster.promise);
  const findBoundFolder = deferred<ReturnType<typeof folder>>();
  const findReassignedFolder = deferred<ReturnType<typeof folder>>();
  const get = vi.fn((projectId: string) => {
    if (projectId === bound.project_id) return findBoundFolder.promise;
    if (projectId === "reassigned-project") return findReassignedFolder.promise;
    return Promise.resolve(folder(main.project_id!, "/different-main-folder"));
  });
  const runBlock = vi.fn();
  let runningFolder: string | undefined;
  let provisional: { id: string; cwd: string } | undefined;
  let heldPrepare: Promise<TerminalShellPreparation> | undefined;
  const prepare = vi.fn(async ({ cwd }: { endpointId: string; cwd?: string }): Promise<TerminalShellPreparation> => {
    if (runningFolder) return heldPrepare ?? { started: false };
    if (provisional) return { preparing: true };
    if (!cwd) return { needsFolder: true };
    provisional = { id: "pending:" + cwd, cwd };
    return heldPrepare ?? { started: true, preparationId: provisional.id };
  });
  const finish = vi.fn(async ({ preparationId, accept }: TerminalShellPreparationDecision) => {
    if (provisional?.id !== preparationId) return false;
    if (accept) runningFolder = provisional.cwd;
    provisional = undefined;
    return true;
  });
  let deliverGlobalFrame!: (payload: string) => void;
  vi.stubGlobal("lensElectron", {
    on: (channel: string, listener: typeof deliverGlobalFrame) => {
      if (channel === "agui") deliverGlobalFrame = listener;
      return () => {};
    },
    terminalRunBlock: runBlock, terminalPrepareSessionShell: prepare, terminalFinishSessionShell: finish,
  });
  if (!globalThis.ResizeObserver) vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  const runtime = createTestRuntime({
    projects: { get } as unknown as LensRuntimeContract["projects"],
    sessions: {
      list,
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
  let mainId: string | undefined;
  function Capture() {
    useGlobalAguiBridge();
    layout = useLayoutPort();
    const surface = layout.state.surfaces[paneId];
    mainId ??= layout.state.regions.main.activeSurfaceId!;
    const mainSurface = layout.state.surfaces[mainId];
    return surface ? <>
      <SurfaceFrameContext.Provider value={{ key: mainSurface.id, placement: "main", underAppHeader: true }}>
        <ChatSurface pane={surfaceToPane(mainSurface, true)} paneId={mainSurface.id} />
      </SurfaceFrameContext.Provider>
      <SurfaceFrameContext.Provider value={{ key: paneId, placement: "rail", underAppHeader: false }}>
        <ChatSurface pane={surfaceToPane(surface, true)} paneId={paneId} />
      </SurfaceFrameContext.Provider>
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
  const door = (verb: "Open" | "Go to") =>
    screen.getByRole<HTMLButtonElement>("button", { name: `${verb} Bound native · Shell` });
  const sessionKey = encodeURIComponent(JSON.stringify(["native", bound.id]));
  const endpointId = `local-session-shell:${sessionKey}`;
  const terminalKeys = () => Object.values(layout.state.surfaces)
    .flatMap((surface) => surface.terminalBinding?.endpoint.endpointId ?? []);
  const shellTab = () => Object.values(layout.state.surfaces)
    .find((surface) => surface.terminalBinding?.endpoint.endpointId === endpointId)?.id;
  // Keep the trusted-click boundary on the door: JSDOM dispatch is not operator input.
  fireEvent.click(door("Open"));
  expect(prepare).not.toHaveBeenCalled();
  await act(async () => openChatOperatorShell(layout, paneId, sessionKey));
  expect(prepare).toHaveBeenCalledExactlyOnceWith({ endpointId });
  expect(runningFolder).toBeUndefined();
  prepare.mockClear();
  expect(terminalKeys()).toEqual([]);

  await act(async () => admitRoster.resolve({ sessions: [main, bound] }));
  const run = await screen.findByRole<HTMLButtonElement>("button", { name: "Run" });
  await waitFor(() => expect(get).toHaveBeenCalledWith("bound-project"));
  expect(run.title).toContain("starting one requires a verified folder");
  await act(async () => findBoundFolder.resolve(folder("bound-project", "/own-native-folder")));
  await waitFor(() => expect(run.title).toBe("Run this command in your session Shell"));
  expect(selectedOperatorShellSession(layout)?.sessionKey).toBe(sessionKey);
  // Keep the trusted-click boundary: JSDOM dispatch is not operator input.
  fireEvent.click(run);
  expect(prepare).not.toHaveBeenCalled();
  expect(runBlock).not.toHaveBeenCalled();
  const mainChat = mainId!;
  const oldPreparation = deferred<TerminalShellPreparation>();
  if (kind === "warm") {
    await act(async () => openChatOperatorShell(layout, paneId, sessionKey));
    expect(runningFolder).toBe("/own-native-folder");
    // Closing the Shell tab leaves the Shell running (reopened below, warm).
    act(() => {
      layout.closeSurface(shellTab()!);
      layout.focusSurface(paneId);
    });
    expect(terminalKeys()).toEqual([]);
  } else {
    heldPrepare = oldPreparation.promise;
    act(() => openChatOperatorShell(layout, paneId, sessionKey));
    expect(provisional?.cwd).toBe("/own-native-folder");
    expect(runningFolder).toBeUndefined();
  }
  expect(prepare).toHaveBeenCalledExactlyOnceWith({ endpointId, cwd: "/own-native-folder" });
  prepare.mockClear();
  finish.mockClear();

  // Feed the same out-of-band CUSTOM frames as the backend. Do not directly
  // dispatch the DOM refresh or invoke a fake `projects_changed` subscriber.
  const emitChange = (name: string, value: Record<string, unknown>) =>
    deliverGlobalFrame(`data: ${JSON.stringify({ type: "CUSTOM", name, value })}\n\n`);
  act(() => emitChange("sessions_changed", { id: bound.id }));
  expect(list).toHaveBeenCalledTimes(2);
  act(() => emitChange("projects_changed", {
    session_id: bound.id, project_id: "reassigned-project", session_project_set: true,
  }));
  expect(list).toHaveBeenCalledTimes(3);
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Run" }).title).toContain("starting one requires a verified folder");
  await act(async () => oldRoster.resolve({ sessions: [session(bound.id, "retired-project")] }));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Run" }).title).toContain("starting one requires a verified folder");
  expect(get).not.toHaveBeenCalledWith("retired-project");
  await act(async () => reassignedRoster.resolve({ sessions: [session(bound.id, "reassigned-project")] }));
  const reassignedRun = await screen.findByRole<HTMLButtonElement>("button", { name: "Run" });
  await waitFor(() => expect(get).toHaveBeenCalledWith("reassigned-project"));
  expect(reassignedRun.title).toContain("starting one requires a verified folder");
  // A warm open waits on IPC, not project data. Let project data repaint before
  // the reply; this is still the same exact session and must reveal its PTY.
  const warm = deferred<TerminalShellPreparation>();
  if (kind === "warm") {
    heldPrepare = warm.promise;
    act(() => openChatOperatorShell(layout, paneId, sessionKey));
    expect(prepare).toHaveBeenCalledExactlyOnceWith({ endpointId });
  }
  await act(async () => findReassignedFolder.resolve(folder("reassigned-project", "/new-bound-folder")));
  await waitFor(() => expect(reassignedRun.title).toBe("Run this command in your session Shell"));
  if (kind === "warm") {
    await act(async () => warm.resolve({ started: false }));
    expect(terminalKeys()).toEqual([endpointId]);
    expect(finish).not.toHaveBeenCalled();
  } else {
    const oldId = "pending:/own-native-folder";
    await act(async () => oldPreparation.resolve({ started: true, preparationId: oldId }));
    expect(finish).toHaveBeenCalledExactlyOnceWith({ endpointId, preparationId: oldId, accept: false });
    expect(provisional).toBeUndefined();
    expect(runningFolder).toBeUndefined();
    expect(terminalKeys()).toEqual([]);
  }
  heldPrepare = undefined;
  prepare.mockClear();
  finish.mockClear();

  // Exercise the actual header callback behind the trusted-click check.
  // A native-bound Shell can start before any Run.
  expect(door(kind === "warm" ? "Go to" : "Open").disabled).toBe(false);
  await act(async () => openChatOperatorShell(layout, paneId, sessionKey));
  expect(terminalKeys()).toEqual([`local-session-shell:${sessionKey}`]);
  expect(layout.state.activeSurfaceId).toBe(shellTab());
  expect(prepare).toHaveBeenCalledExactlyOnceWith({
    endpointId, cwd: "/new-bound-folder",
  });
  expect(runningFolder).toBe(kind === "warm" ? "/own-native-folder" : "/new-bound-folder");
  if (kind === "cold") expect(finish).toHaveBeenCalledExactlyOnceWith({
    endpointId, preparationId: "pending:/new-bound-folder", accept: true,
  });
  else expect(finish).not.toHaveBeenCalled();
  expect(runBlock).not.toHaveBeenCalled();

  // T-910 story 3: the session's Shell tab does not follow the selected chat.
  act(() => layout.focusSurface(mainChat));
  expect(terminalKeys()).toEqual([`local-session-shell:${sessionKey}`]);
  act(() => layout.focusSurface(paneId));
  expect(terminalKeys()).toEqual([`local-session-shell:${sessionKey}`]);
  expect(layout.state.activeSurfaceId).toBe(paneId);
  expect(prepare).toHaveBeenCalledOnce();
});
