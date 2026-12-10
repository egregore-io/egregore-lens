// @vitest-environment jsdom
//
// T-969: a main-chat draft and the session its first send mints are ONE
// conversation. Mounted: the real docked Composer on a contract whose submit
// is the production first-send path (useSessionTurnActions.send →
// sessions.create → "lens:new-chat-created" → setSessionId → initAgent →
// sendMessage), and whose New conversation is the production newChat.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  surfaceUserActionError: vi.fn(),
  compress: vi.fn(),
  writeImageAttachment: vi.fn(),
  createObjectURL: vi.fn(() => "blob:preview"),
}));

vi.mock("@/stores/toasts", () => ({ toast: vi.fn() }));
vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: vi.fn().mockResolvedValue({ groups: [] }) }),
}));
const lensRuntime = vi.hoisted(() => ({
  windows: {
    getPathForFile: () => "",
    writeImageAttachment: (...args: unknown[]) => mocks.writeImageAttachment(...args),
  },
  providers: { list: async () => ({ groups: [] }) },
}));
vi.mock("@/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/runtime")>()),
  useLensRuntimeOptional: () => lensRuntime,
  useLensRuntime: () => lensRuntime,
}));
vi.mock("@/stores/userActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/userActions")>()),
  surfaceUserActionError: (...args: unknown[]) => mocks.surfaceUserActionError(...args),
}));
vi.mock("@/ui/features/chat/attachments/imageCompression", () => ({
  compressImageForAttachment: (...args: unknown[]) => mocks.compress(...args),
}));
vi.mock("@/stores/session/sessions/runtime/lifecycle", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/session/sessions/runtime/lifecycle")>()),
  armActiveTurn: (deps: { acceptActiveTurnEventsRef: { current: boolean } }) => {
    deps.acceptActiveTurnEventsRef.current = true;
  },
}));

import { useSessionTurnActions } from "@/stores/session/sessions/runtime/useSessionTurnActions";
import { createSessionQueueStore } from "@/stores/session/sessions/runtime/sessionQueueStore";
import { useSessionNavigationActions } from "@/stores/session/sessions/runtime/useSessionNavigationActions";
import { buildChatContract, createUnavailableChatAddOns } from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { Composer } from "./Composer";
import { inspectComposerDrafts, resetComposerDraftsForTests } from "./ComposerDraft";

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const MINTED = "sess-minted";
const mintedKey = `main\u0000\u0000session:${MINTED}`;

type Created = { session_id: string; provider: string; scaffolds: string[]; profile_id: string };

const SECOND = "sess-second";

/**
 * The production backend seam the first send goes through, shaped like
 * service.py: each command takes effect when it ARRIVES (its reply may be
 * held). new_session mints the next id and binds current_session_id only
 * when bind_as_current; init_agent binds its session; send_message targets
 * body.session_id or, if absent, current_session_id, and never moves it.
 */
function backend() {
  const state = {
    current: null as string | null,
    ids: [MINTED, SECOND],
    createGates: [] as Array<Promise<unknown>>,
    initGates: [] as Array<Promise<unknown>>,
    sendGates: [] as Array<Promise<unknown>>,
    refuse: new Set<string>(),
    sends: [] as Array<{ text: string; arg: string | null; session: string | null }>,
  };
  return {
    state,
    sessions: {
      create: vi.fn(
        async (
          _provider?: string,
          _scaffolds?: string[],
          _epoch?: number,
          _client?: string,
          _project?: string | null,
          _profile?: string | null,
          bindAsCurrent: boolean = true,
        ): Promise<Created> => {
          const id = state.ids.shift() ?? `sess-${Math.random()}`;
          if (bindAsCurrent) state.current = id;
          const gate = state.createGates.shift();
          if (gate) await gate;
          return { session_id: id, provider: "anthropic", scaffolds: [], profile_id: "p1" };
        },
      ),
    },
    profiles: { getActive: vi.fn() },
    projects: { setSessionProject: vi.fn(async () => true) },
    chat: {
      initAgent: vi.fn(async (_provider?: string, _scaffolds?: string[], sessionId?: string | null) => {
        const id = sessionId ?? state.current;
        if (id) state.current = id;
        const gate = state.initGates.shift();
        if (gate) await gate;
        return { session_id: id, provider: "anthropic", running: false, snapshot: { messages: [] } };
      }),
      sendMessage: vi.fn(
        async (text?: string, _mode?: string, sessionId?: string | null): Promise<{ task_id: string }> => {
          const session = sessionId ?? state.current;
          state.sends.push({ text: text ?? "", arg: sessionId ?? null, session });
          const gate = state.sendGates.shift();
          if (gate) await gate;
          if (state.refuse.has(text ?? "")) throw new Error(`refused: ${text}`);
          return { task_id: "task-1" };
        },
      ),
    },
  };
}

type Handle = {
  newChat(): void;
  sessionId(): string | null;
  open(id: string): void;
  applyMountedInit: ReturnType<typeof vi.fn>;
  /** The pane's own turn state, as the production turn actions write it. */
  turn: {
    taskIdRef: { current: string | null };
    acceptActiveTurnEventsRef: { current: boolean };
    toolCallAnchorsRef: { current: Map<string, unknown> };
    setBootError: ReturnType<typeof vi.fn>;
    setInFlight: ReturnType<typeof vi.fn>;
    clearStreaming: ReturnType<typeof vi.fn>;
  };
};

function MainChat({ runtime, handle }: { runtime: ReturnType<typeof backend>; handle: { current: Handle | null } }) {
  const [sessionId, setSessionIdState] = useState<string | null>(null);
  const setRef = useRef(setSessionIdState);
  setRef.current = setSessionIdState;
  const depsRef = useRef<{ turn: Record<string, unknown>; nav: Record<string, unknown> } | null>(null);
  if (!depsRef.current) {
    const sessionIdRef = { current: null as string | null };
    const setSessionId = (id: string | null) => setRef.current(id);
    const shared = {
      acceptActiveTurnEventsRef: { current: false },
      messagesRef: { current: [] as unknown[] },
      mountedRef: { current: false },
      optimisticUserMessagesRef: { current: [] as unknown[] },
      taskIdRef: { current: null as string | null },
      inFlightRef: { current: false },
      navigationEpochRef: { current: 0 },
      navigationClientIdRef: { current: "client-1" },
      pendingDraftProjectIdRef: { current: null as string | null },
      activeProfileRef: { current: { profile_id: "p1", bundle: { provider: "anthropic", scaffolds: [] } } },
      sessionIdRef,
      setSessionId,
    };
    const localSessionResetDeps = {
      ...shared,
      setMessages: vi.fn(),
      setOptimisticUserMessages: vi.fn(),
      setInFlight: vi.fn(),
      setBootError: vi.fn(),
      setSnapshot: vi.fn(),
      setChatHydrationStatus: vi.fn(),
      setChatViewport: vi.fn(),
      setSessionUiState: vi.fn(),
      setOverseerStatus: vi.fn(),
      setActiveSessionMeta: vi.fn(),
      updateToolCalls: vi.fn(),
      clearStreaming: vi.fn(),
      snapshotRef: { current: null },
      staleTurnNotRunningCountRef: { current: 0 },
    };
    depsRef.current = {
      turn: {
        ...shared,
        activeProfile: { profile_id: "p1" },
        activeTurnOutputStartedRef: { current: false },
        activeTurnModeRef: { current: null },
        activeTurnStateDeps: {
          acceptActiveTurnEventsRef: shared.acceptActiveTurnEventsRef,
          staleTurnNotRunningCountRef: { current: 0 },
          taskIdRef: shared.taskIdRef,
        },
        adoptSessionProfile: vi.fn(),
        apiMode: "stream",
        applyMountedInit: vi.fn(),
        applySnapshotToolCalls: vi.fn(),
        clearBackgroundHydrationTimer: vi.fn(),
        clearStreaming: vi.fn(),
        coldSessionIdsRef: { current: new Set<string>() },
        draftProfileSyncRef: { current: null },
        inFlight: false,
        lastTurnActivityAtRef: { current: 0 },
        loadMountedSession: vi.fn(),
        partialChatHydrationSessionRef: { current: null },
        pendingBranchesRef: { current: new Map() },
        pending: [],
        sessionQueues: createSessionQueueStore(() => {}),
        runtime,
        setActiveSessionMeta: vi.fn(),
        setBootError: vi.fn(),
        setInFlight: vi.fn(),
        setReconciledMessages: vi.fn(),
        setSnapshot: vi.fn(),
        setOptimisticUserMessages: vi.fn(),
        toolCallAnchorsRef: { current: new Map() },
      },
      nav: {
        ...shared,
        localSessionResetDeps,
        runtime,
        activeProfile: null,
        activeTurnOutputStartedRef: { current: false },
        apiModeRef: { current: "stream" },
        applyMountedInit: vi.fn(),
        applySnapshotToolCalls: vi.fn(),
        clearBackgroundHydrationTimer: vi.fn(),
        clearStreaming: vi.fn(),
        coldSessionIdsRef: { current: new Set<string>() },
        draftProfileSyncRef: { current: null },
        hydrationPromiseRef: { current: null },
        loadMountedSession: vi.fn(async () => ({})),
        partialChatHydrationSessionRef: { current: null },
        pendingBranchesRef: { current: new Map() },
        refreshActiveProfile: vi.fn(),
        refreshChatFromPactStream: vi.fn(),
        readCachedPactChatState: vi.fn(() => ({ messages: [], toolCalls: [], auxiliaryBubbles: [], rowCount: 0 })),
        setActiveProfile: vi.fn(),
        setActiveSessionMeta: vi.fn(),
        setApiMode: vi.fn(),
        setAuxiliaryBubbles: vi.fn(),
        setBootError: vi.fn(),
        setChatHydrationStatus: vi.fn(),
        setInFlight: vi.fn(),
        setMessages: vi.fn(),
        setOptimisticUserMessages: vi.fn(),
        setProfiles: vi.fn(),
        setReconciledMessages: vi.fn(),
        setSnapshot: vi.fn(),
        snapshotRef: { current: null },
        toolCallsRef: { current: [] as unknown[] },
        updateToolCalls: vi.fn(),
        backgroundHydrationTimerRef: { current: null },
      },
    };
  }
  const turn = useSessionTurnActions(depsRef.current.turn);
  const nav = useSessionNavigationActions(depsRef.current.nav);
  handle.current = {
    applyMountedInit: depsRef.current!.turn.applyMountedInit as ReturnType<typeof vi.fn>,
    turn: depsRef.current!.turn as unknown as Handle["turn"],
    newChat: () => nav.newChat(),
    sessionId: () => sessionId,
    // Opening a session in the pane: the session id the composer follows.
    open: (id: string) => {
      (depsRef.current!.turn.sessionIdRef as { current: string | null }).current = id;
      setSessionIdState(id);
    },
  };
  const contract = buildChatContract({
    core: {
      identity: { chatId: "main", scope: "primary", sessionId },
      transcript: {
        hydrationStatus: "idle",
        projectionMode: "current_surface",
        viewport: null,
        messages: [],
        rows: [],
        toolCalls: [],
        snapshot: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        // The production chat port (SessionStoreProvider.sendMessage):
        // send(text, mode, attachments, { attemptId }).
        submit: (input) =>
          turn.send(
            input.text,
            "stream",
            input.attachments ?? [],
            input.attemptId ? { attemptId: input.attemptId } : undefined,
          ),
        stop() {},
      },
      lifecycle: { status: "ready", ready: true, inFlight: false, bootError: null, activeSessionMeta: null },
    },
    addOns: {
      ...createUnavailableChatAddOns("test"),
      attachments: { available: true, kinds: ["image"] },
    },
  });
  return (
    <ChatContractProvider contract={contract}>
      <Composer />
    </ChatContractProvider>
  );
}

function mount() {
  const runtime = backend();
  const handle: { current: Handle | null } = { current: null };
  const view = render(<MainChat runtime={runtime} handle={handle} />);
  return { runtime, handle, unmount: () => view.unmount() };
}

const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
async function typeAndAttach(text: string, file = "cat.png") {
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.change(screen.getByLabelText("Choose image attachment"), {
    target: { files: [new File(["cat"], file, { type: "image/png" })] },
  });
  await screen.findByText(file);
}
const send = () => fireEvent.keyDown(box(), { key: "Enter" });
const drafts = () => inspectComposerDrafts();

beforeEach(() => {
  mocks.surfaceUserActionError.mockReset();
  mocks.writeImageAttachment.mockReset();
  mocks.writeImageAttachment.mockResolvedValue("/tmp/lens-image-attachments/cat.jpg");
  const blob = new Blob(["jpeg"], { type: "image/jpeg" });
  mocks.compress.mockResolvedValue({
    blob,
    bytes: blob.size,
    compressed: true,
    height: 10,
    mimeType: "image/jpeg",
    name: "cat.jpg",
    originalBytes: 3,
    originalHeight: 10,
    originalMimeType: "image/png",
    originalWidth: 10,
    width: 10,
  });
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: mocks.createObjectURL });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
});

afterEach(async () => {
  cleanup();
  // Released drafts are retained for their chat; each case starts with none.
  await Promise.resolve();
  resetComposerDraftsForTests();
});

describe("a main-chat draft and the session its first send mints are one conversation", () => {
  it("a first send that mints a session and is refused: the visible pane shows the restored text and attachments", async () => {
    const { runtime, handle } = mount();
    runtime.chat.sendMessage.mockRejectedValueOnce(new Error("delivery refused"));
    await typeAndAttach("first message");
    send();
    await waitFor(() => expect(runtime.chat.sendMessage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalled());
    // The session was really created and published: the pane shows it.
    expect(handle.current!.sessionId()).toBe(MINTED);
    expect(box().value).toBe("first message");
    expect(screen.getByText("cat.png")).toBeTruthy();
    expect(drafts()).toContainEqual(
      expect.objectContaining({ key: mintedKey, text: "first message", attachments: 1 }),
    );
  });

  it("a first send refused before any session is created stays on the draft, restored", async () => {
    const { runtime, handle } = mount();
    runtime.sessions.create.mockRejectedValueOnce(new Error("could not create"));
    await typeAndAttach("first message");
    send();
    await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalled());
    expect(handle.current!.sessionId()).toBeNull();
    expect(box().value).toBe("first message");
    expect(screen.getByText("cat.png")).toBeTruthy();
  });

  it("a first send that succeeds: the minted session's draft is empty and the draft slot is gone", async () => {
    const { runtime, handle } = mount();
    await typeAndAttach("first message");
    send();
    await waitFor(() => expect(runtime.chat.sendMessage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(handle.current!.sessionId()).toBe(MINTED));
    await waitFor(() => expect(screen.queryByText("cat.png")).toBeNull());
    expect(box().value).toBe("");
    const keys = drafts().map((entry) => entry.key);
    expect(keys).toContain(mintedKey);
    expect(keys.filter((key) => key.includes("draft:"))).toEqual([]);
  });

  it("New conversation starts empty after an unsent draft", async () => {
    const { handle } = mount();
    await typeAndAttach("unsent words");
    act(() => handle.current!.newChat());
    expect(box().value).toBe("");
    expect(screen.queryByText("cat.png")).toBeNull();
  });

  it("New conversation starts empty after a refused first send", async () => {
    const { runtime, handle } = mount();
    runtime.chat.sendMessage.mockRejectedValueOnce(new Error("delivery refused"));
    await typeAndAttach("first message");
    send();
    await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalled());
    act(() => handle.current!.newChat());
    expect(handle.current!.sessionId()).toBeNull();
    expect(box().value).toBe("");
    expect(screen.queryByText("cat.png")).toBeNull();
  });

  it("a held first send settling after a New conversation never touches the new draft", async () => {
    const { runtime, handle } = mount();
    const held = deferred<{ task_id: string }>();
    runtime.chat.sendMessage.mockImplementationOnce(() => held.promise);
    await typeAndAttach("first message");
    send();
    await waitFor(() => expect(runtime.chat.sendMessage).toHaveBeenCalledTimes(1));
    act(() => handle.current!.newChat());
    expect(box().value).toBe("");

    await act(async () => held.reject(new Error("delivery refused")));
    await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalled());
    expect(handle.current!.sessionId()).toBeNull();
    expect(box().value).toBe("");
    expect(screen.queryByText("cat.png")).toBeNull();
    // The refused text went back to the conversation it was sent from.
    expect(drafts()).toContainEqual(
      expect.objectContaining({ key: mintedKey, text: "first message", attachments: 1 }),
    );
  });

  // ── New conversation while the first send's session is still being created ──

  async function createHeldThenNewConversation(runtime: ReturnType<typeof backend>, handle: { current: Handle | null }) {
    const create = deferred<{ session_id: string; provider: string; scaffolds: string[]; profile_id: string }>();
    runtime.sessions.create.mockImplementationOnce(() => create.promise);
    await typeAndAttach("first message");
    send();
    await waitFor(() => expect(runtime.sessions.create).toHaveBeenCalledTimes(1));
    act(() => handle.current!.newChat());
    expect(box().value).toBe("");
    return create;
  }

  it("create held, New conversation, then the send succeeds: the pane stays on the new empty draft", async () => {
    const { runtime, handle } = mount();
    const create = await createHeldThenNewConversation(runtime, handle);
    await act(async () =>
      create.resolve({ session_id: MINTED, provider: "anthropic", scaffolds: [], profile_id: "p1" }),
    );
    await waitFor(() => expect(runtime.chat.sendMessage).toHaveBeenCalledTimes(1));
    await act(async () => {});
    // Delivered into the minted session it created, with the sent message.
    const sent = runtime.chat.sendMessage.mock.calls as unknown as unknown[][];
    const inits = runtime.chat.initAgent.mock.calls as unknown as unknown[][];
    expect(sent[0]!.slice(0, 3)).toEqual(["first message", "stream", MINTED]);
    // Detached: no binding init for it; the exact-session send alone.
    expect(inits).toHaveLength(0);
    // The pane stayed where the user went.
    expect(handle.current!.sessionId()).toBeNull();
    expect(box().value).toBe("");
    expect(screen.queryByText("cat.png")).toBeNull();
    expect(drafts()).toContainEqual(expect.objectContaining({ key: mintedKey, text: "", attachments: 0 }));
  });

  it("create held, New conversation, then the send is refused: the new draft stays empty and the minted session holds the retry", async () => {
    const { runtime, handle } = mount();
    runtime.chat.sendMessage.mockRejectedValueOnce(new Error("delivery refused"));
    const create = await createHeldThenNewConversation(runtime, handle);
    await act(async () =>
      create.resolve({ session_id: MINTED, provider: "anthropic", scaffolds: [], profile_id: "p1" }),
    );
    await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalled());
    expect(handle.current!.sessionId()).toBeNull();
    expect(box().value).toBe("");
    expect(screen.queryByText("cat.png")).toBeNull();

    // Opening the minted session shows the restored text and attachment.
    act(() => handle.current!.open(MINTED));
    expect(box().value).toBe("first message");
    expect(screen.getByText("cat.png")).toBeTruthy();
  });

  it("create held with no navigation meanwhile: the pane moves to the minted session as before (hand-off kept)", async () => {
    const { runtime, handle } = mount();
    const create = deferred<{ session_id: string; provider: string; scaffolds: string[]; profile_id: string }>();
    runtime.sessions.create.mockImplementationOnce(() => create.promise);
    runtime.chat.sendMessage.mockRejectedValueOnce(new Error("delivery refused"));
    await typeAndAttach("first message");
    send();
    await waitFor(() => expect(runtime.sessions.create).toHaveBeenCalledTimes(1));
    await act(async () =>
      create.resolve({ session_id: MINTED, provider: "anthropic", scaffolds: [], profile_id: "p1" }),
    );
    await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalled());
    expect(handle.current!.sessionId()).toBe(MINTED);
    expect(box().value).toBe("first message");
    expect(screen.getByText("cat.png")).toBeTruthy();
  });

  // ── Exact mint ownership and the backend's current session ──

  it.each(["A then B", "B then A"])(
    "two held creates (A, New conversation, B) settling %s: each refusal restores into its own session only",
    async (order) => {
      const { runtime, handle } = mount();
      const A_KEY = mintedKey;
      const B_KEY = `main\u0000\u0000session:${SECOND}`;
      const gateA = deferred<void>();
      const gateB = deferred<void>();
      runtime.state.createGates.push(gateA.promise, gateB.promise);
      runtime.state.refuse = new Set(["text A", "text B"]);

      await typeAndAttach("text A", "a.png");
      send();
      await waitFor(() => expect(runtime.sessions.create).toHaveBeenCalledTimes(1));
      act(() => handle.current!.newChat());
      await typeAndAttach("text B", "b.png");
      send();
      await waitFor(() => expect(runtime.sessions.create).toHaveBeenCalledTimes(2));

      const settle = order === "A then B" ? [gateA, gateB] : [gateB, gateA];
      for (const gate of settle) {
        await act(async () => gate.resolve());
        await act(async () => {});
      }
      await waitFor(() => expect(runtime.state.sends).toHaveLength(2));
      await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalledTimes(2));

      // Each message went to its own session, by exact id.
      expect(runtime.state.sends.find((sent) => sent.text === "text A")?.session).toBe(MINTED);
      expect(runtime.state.sends.find((sent) => sent.text === "text B")?.session).toBe(SECOND);
      // Each retry draft is its own session's.
      const all = drafts();
      expect(all).toContainEqual(expect.objectContaining({ key: A_KEY, text: "text A", attachments: 1 }));
      expect(all).toContainEqual(expect.objectContaining({ key: B_KEY, text: "text B", attachments: 1 }));
      // The pane is B (the foreground attempt), showing only B's retry.
      expect(handle.current!.sessionId()).toBe(SECOND);
      expect(box().value).toBe("text B");
      expect(screen.getByText("b.png")).toBeTruthy();
      expect(screen.queryByText("a.png")).toBeNull();
      // The backend's active slot is B's; late A never moved it.
      expect(runtime.state.current).toBe(SECOND);
    },
  );

  it("a late detached A leaves the backend's current session where the user is (no bind, no init)", async () => {
    const { runtime, handle } = mount();
    const gateA = deferred<void>();
    runtime.state.createGates.push(gateA.promise);
    await typeAndAttach("text A");
    send();
    await waitFor(() => expect(runtime.sessions.create).toHaveBeenCalledTimes(1));
    act(() => handle.current!.newChat());
    await act(async () => gateA.resolve());
    await waitFor(() => expect(runtime.state.sends).toHaveLength(1));
    expect(runtime.state.sends[0]).toEqual({ text: "text A", arg: MINTED, session: MINTED });
    expect(runtime.chat.initAgent).not.toHaveBeenCalled();
    expect(runtime.state.current).toBeNull();
    expect(handle.current!.sessionId()).toBeNull();
  });

  it("a switch during init: the send goes to the attempt's own session, the pane stays where the user went", async () => {
    const { runtime, handle } = mount();
    const initGate = deferred<void>();
    runtime.state.initGates.push(initGate.promise);
    await typeAndAttach("text A");
    send();
    // A is foreground at create: published, then its init is held.
    await waitFor(() => expect(runtime.chat.initAgent).toHaveBeenCalledTimes(1));
    expect(handle.current!.sessionId()).toBe(MINTED);
    act(() => handle.current!.newChat());
    expect(handle.current!.sessionId()).toBeNull();
    handle.current!.applyMountedInit.mockClear();

    await act(async () => initGate.resolve());
    await waitFor(() => expect(runtime.state.sends).toHaveLength(1));
    // Sent by exact id to A, never to whatever the pane points at now.
    expect(runtime.state.sends[0]).toEqual({ text: "text A", arg: MINTED, session: MINTED });
    // Not mounted into the pane the user moved to.
    expect(handle.current!.applyMountedInit).not.toHaveBeenCalled();
    expect(handle.current!.sessionId()).toBeNull();
    // A bound current only while it was the foreground attempt.
    expect(runtime.state.current).toBe(MINTED);
  });
});

describe("a second mounted composer host never claims another host's mint", () => {
  it("the side host's own pending draft stays its own when the main chat mints", async () => {
    const runtime = backend();
    const handle: { current: Handle | null } = { current: null };
    runtime.state.refuse = new Set(["text A"]);
    const sideSubmit = deferred<void>();
    function SideHost() {
      const contract = buildChatContract({
        core: {
          identity: { chatId: "side", scope: "secondary", sessionId: null },
          transcript: {
            hydrationStatus: "idle",
            projectionMode: "current_surface",
            viewport: null,
            messages: [],
            rows: [],
            toolCalls: [],
            snapshot: null,
          },
          composer: { mode: "stream", readonly: false, submit: () => sideSubmit.promise, stop() {} },
          lifecycle: { status: "ready", ready: true, inFlight: false, bootError: null, activeSessionMeta: null },
        },
        addOns: { ...createUnavailableChatAddOns("test"), attachments: { available: true, kinds: ["image"] } },
      });
      return (
        <ChatContractProvider contract={contract}>
          <Composer />
        </ChatContractProvider>
      );
    }
    render(
      <>
        <div data-testid="main-host">
          <MainChat runtime={runtime} handle={handle} />
        </div>
        <div data-testid="side-host">
          <SideHost />
        </div>
      </>,
    );
    const main = within(screen.getByTestId("main-host"));
    const side = within(screen.getByTestId("side-host"));
    // The side host has a send of its own in flight.
    fireEvent.change(side.getByRole("textbox"), { target: { value: "side text" } });
    fireEvent.keyDown(side.getByRole("textbox"), { key: "Enter" });
    // The main chat's first send mints and is refused.
    fireEvent.change(main.getByRole("textbox"), { target: { value: "text A" } });
    fireEvent.keyDown(main.getByRole("textbox"), { key: "Enter" });
    await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalled());

    const keys = drafts().map((entry) => entry.key);
    expect(keys.filter((key) => key.startsWith("side\u0000") && key.includes("session:"))).toEqual([]);
    expect(drafts()).toContainEqual(expect.objectContaining({ key: "side\u0000\u0000draft:0", submitting: true }));
    expect(drafts()).toContainEqual(expect.objectContaining({ key: mintedKey, text: "text A" }));
    expect((main.getByRole("textbox") as HTMLTextAreaElement).value).toBe("text A");
    sideSubmit.resolve();
  });
});

describe("every outcome of a first send settles to its own attempt, never into the pane it left", () => {
  const A_DRAFT = "main\u0000\u0000draft:0";
  function clearPaneSpies(handle: { current: Handle | null }) {
    handle.current!.turn.setBootError.mockClear();
    handle.current!.turn.setInFlight.mockClear();
    handle.current!.turn.clearStreaming.mockClear();
  }
  function expectPaneUntouched(handle: { current: Handle | null }) {
    expect(handle.current!.turn.setBootError).not.toHaveBeenCalled();
    expect(handle.current!.turn.setInFlight).not.toHaveBeenCalled();
    expect(handle.current!.turn.clearStreaming).not.toHaveBeenCalled();
  }

  it("A's create rejection after navigating to B: no A error or running state in B; A's retry is back in A's draft", async () => {
    const { runtime, handle } = mount();
    const gateA = deferred<void>();
    runtime.state.createGates.push(gateA.promise);
    await typeAndAttach("text A", "a.png");
    send();
    await waitFor(() => expect(runtime.sessions.create).toHaveBeenCalledTimes(1));
    act(() => handle.current!.newChat());
    clearPaneSpies(handle);

    await act(async () => gateA.reject(new Error("create refused")));
    await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalled());
    expectPaneUntouched(handle);
    expect(box().value).toBe("");
    expect(screen.queryByText("a.png")).toBeNull();
    expect(drafts()).toContainEqual(expect.objectContaining({ key: A_DRAFT, text: "text A", attachments: 1 }));
  });

  it("A's init rejection after navigating to B: no A error or running state in B; A's retry is back in A's session draft", async () => {
    const { runtime, handle } = mount();
    const initGate = deferred<void>();
    runtime.state.initGates.push(initGate.promise);
    await typeAndAttach("text A", "a.png");
    send();
    await waitFor(() => expect(runtime.chat.initAgent).toHaveBeenCalledTimes(1));
    act(() => handle.current!.newChat());
    clearPaneSpies(handle);

    await act(async () => initGate.reject(new Error("init refused")));
    await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalled());
    expectPaneUntouched(handle);
    expect(box().value).toBe("");
    expect(drafts()).toContainEqual(expect.objectContaining({ key: mintedKey, text: "text A", attachments: 1 }));
  });

  async function aSendHeldThenBInFlight(runtime: ReturnType<typeof backend>, handle: { current: Handle | null }) {
    const aSend = deferred<void>();
    runtime.state.sendGates.push(aSend.promise);
    await typeAndAttach("text A", "a.png");
    send();
    await waitFor(() => expect(runtime.state.sends).toHaveLength(1));
    act(() => handle.current!.newChat());
    // B's own first send is in flight (its create is held): B's turn is armed.
    runtime.state.createGates.push(deferred<void>().promise);
    await typeAndAttach("text B", "b.png");
    send();
    await waitFor(() => expect(runtime.sessions.create).toHaveBeenCalledTimes(2));
    expect(handle.current!.turn.acceptActiveTurnEventsRef.current).toBe(true);
    expect(handle.current!.turn.taskIdRef.current).toBeNull();
    clearPaneSpies(handle);
    return aSend;
  }

  it("A's send acknowledged after navigating to session B: no A task or anchor in B", async () => {
    const { runtime, handle } = mount();
    const aSend = deferred<void>();
    runtime.state.sendGates.push(aSend.promise);
    await typeAndAttach("text A", "a.png");
    send();
    await waitFor(() => expect(runtime.state.sends).toHaveLength(1));
    // The user opens an existing session B whose own turn is running: the
    // pane has a session, so the anchor write path is live.
    act(() => handle.current!.newChat());
    act(() => handle.current!.open("sess-b"));
    handle.current!.turn.acceptActiveTurnEventsRef.current = true;
    handle.current!.turn.taskIdRef.current = null;
    clearPaneSpies(handle);

    await act(async () => aSend.resolve());
    await act(async () => {});
    const anchorKeys = [...handle.current!.turn.toolCallAnchorsRef.current.keys()];
    expect(anchorKeys.filter((key) => key.startsWith("sess-b") && key.includes("task-1"))).toEqual([]);
    expect(handle.current!.turn.taskIdRef.current).toBeNull();
    expect(handle.current!.turn.acceptActiveTurnEventsRef.current).toBe(true);
    expectPaneUntouched(handle);
  });

  it("A's send refused after navigating to B: no A error in B, B's turn kept, A's retry back in A's session draft", async () => {
    const { runtime, handle } = mount();
    runtime.state.refuse = new Set(["text A"]);
    const aSend = await aSendHeldThenBInFlight(runtime, handle);
    await act(async () => aSend.resolve());
    await waitFor(() => expect(mocks.surfaceUserActionError).toHaveBeenCalled());
    expectPaneUntouched(handle);
    expect(handle.current!.turn.acceptActiveTurnEventsRef.current).toBe(true);
    expect(drafts()).toContainEqual(expect.objectContaining({ key: mintedKey, text: "text A", attachments: 1 }));
    expect(screen.queryByText("a.png")).toBeNull();
  });
});

// Story 2 P2 follow-ups (nel, review of 11c9f7532), T-910 story 3.
describe("the draft registry after a host retargets or unmounts mid-send", () => {
  const sessionKey = (id: string) => `main\u0000\u0000session:${id}`;

  it("a host retargeting across sessions keeps no stale seats: empty drafts go, typed ones are retained under the cap", async () => {
    const { handle } = mount();
    for (let i = 0; i < 20; i += 1) {
      act(() => handle.current!.open(`s-${i}`));
      if (i < 2) fireEvent.change(box(), { target: { value: `typed ${i}` } });
    }
    await act(async () => {});
    expect(drafts().filter((entry) => entry.seated).map((entry) => entry.key)).toEqual([sessionKey("s-19")]);
    expect(drafts().filter((entry) => !entry.seated).map((entry) => [entry.key, entry.text])).toEqual([
      [sessionKey("s-0"), "typed 0"],
      [sessionKey("s-1"), "typed 1"],
    ]);

    // Typed drafts beyond the cap: only the 16 most recent are kept.
    for (let i = 0; i < 20; i += 1) {
      act(() => handle.current!.open(`t-${i}`));
      fireEvent.change(box(), { target: { value: `more ${i}` } });
    }
    act(() => handle.current!.open("last"));
    await act(async () => {});
    const retained = drafts().filter((entry) => !entry.seated);
    expect(retained).toHaveLength(16);
    expect(retained.at(-1)).toMatchObject({ key: sessionKey("t-19"), text: "more 19" });
    // Coming back to a retained session still gets its own draft.
    act(() => handle.current!.open("t-19"));
    expect(box().value).toBe("more 19");
  });

  it("the draft tab unmounted while create is held, then the detached send is refused: the retry is in the minted session's draft", async () => {
    const { runtime, handle, unmount } = mount();
    runtime.chat.sendMessage.mockRejectedValueOnce(new Error("delivery refused"));
    const create = await createHeldThenNewConversationOutside(runtime, handle);
    unmount();
    await act(async () => {});
    await act(async () =>
      create.resolve({ session_id: MINTED, provider: "anthropic", scaffolds: [], profile_id: "p1" }),
    );
    await waitFor(() => expect(runtime.chat.sendMessage).toHaveBeenCalledTimes(1));
    await act(async () => {});
    await act(async () => {});
    const minted = drafts().find((entry) => entry.key === mintedKey);
    expect(minted).toMatchObject({ text: "first message", attachments: 1 });
    expect(drafts().filter((entry) => entry.key.includes("draft:") && entry.text)).toEqual([]);
  });

  async function createHeldThenNewConversationOutside(
    runtime: ReturnType<typeof backend>,
    handle: { current: Handle | null },
  ) {
    const create = deferred<{ session_id: string; provider: string; scaffolds: string[]; profile_id: string }>();
    runtime.sessions.create.mockImplementationOnce(() => create.promise);
    await typeAndAttach("first message");
    send();
    await waitFor(() => expect(runtime.sessions.create).toHaveBeenCalledTimes(1));
    act(() => handle.current!.newChat());
    return create;
  }
});
