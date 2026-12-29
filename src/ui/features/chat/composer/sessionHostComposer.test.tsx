// @vitest-environment jsdom
//
// each window or pane that shows a session is the
// OWNER of that session, not a view of one owned elsewhere. Every session host
// (main pane, split, right region, pop-out window) wears the full composer:
// terminal door, context ring, session brief and project picker. A narrow host
// folds them into More, keeping each one's action and name. Send and Stop
// never fold.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PendingMessage, ProjectMeta } from "@/ports";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import type { SurfacePlacement } from "@/ui/workbench/frame/surfaceHeader";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import { ChatContractProvider } from "../chatContractContext";
import { COMPOSER_PROJECT_FOLD_MAX_WIDTH } from "./composerHost";

const state = vi.hoisted(() => ({
  chat: {
    sessionId: "sess-1" as string | null,
    activeSessionMeta: { id: "sess-1", project_id: null as string | null },
    inFlight: false,
    overseerStatus: null,
    pendingMessages: [] as PendingMessage[],
    removeQueuedMessage: vi.fn(),
    sendQueuedMessages: vi.fn(async () => {}),
    snapshot: null,
    stop: vi.fn(),
    toolCalls: [],
    newChat: vi.fn(async () => {}),
  },
  runtime: {
    chat: { respondControl: vi.fn() },
    providers: { list: vi.fn(async () => ({ groups: [] })) },
    projects: {
      list: vi.fn(async (): Promise<{ projects: ProjectMeta[] }> => ({ projects: [] })),
      // The real wire acknowledgement (projects.set_session_project).
      setSessionProject: vi.fn(async () => true),
    },
  },
  layout: { openSurface: vi.fn(() => "brief-surface") },
}));

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({
    listProviders: vi.fn().mockResolvedValue({ groups: [] }),
    getSubscriptionUsage: vi.fn().mockResolvedValue({ available: false, buckets: [] }),
  }),
}));
vi.mock("@/runtime", () => ({
  useLensRuntime: () => state.runtime,
  useLensRuntimeOptional: () => state.runtime,
}));
vi.mock("@/stores/session/sessions", () => ({
  useChatPort: () => state.chat,
}));
vi.mock("@/stores/workbench/layout/layoutStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/workbench/layout/layoutStore")>()),
  useLayoutPortOptional: () => state.layout,
}));
vi.mock("@/stores/ai/scaffolds", () => ({
  useScaffoldPort: () => ({ getScaffold: () => undefined }),
}));
vi.mock("@/stores/controlRequests/controlRequests", () => ({
  useControlRequests: () => [],
  respondToControlRequest: vi.fn(),
}));
vi.mock("@/stores/userActions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/userActions")>()),
  surfaceUserActionError: vi.fn(),
}));

import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { ComposerInput } from "./ComposerInput";
import { describeDesigns, openComposerMenu, press } from "@/testing/composerDesigns";
import { useNativeSessionOwnership } from "@/stores/session/chatPanes/nativeSessionOwnership";

// Every measured element reports the host width; observers can be told a new one.
let hostWidth = 0;
const observers = new Set<FakeResizeObserver>();
class FakeResizeObserver {
  private readonly targets = new Set<Element>();
  constructor(private readonly callback: ResizeObserverCallback) {
    observers.add(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
    observers.delete(this);
  }
  fire() {
    const entries = [...this.targets].map(
      (target) => ({ target, contentRect: { width: hostWidth } }) as unknown as ResizeObserverEntry,
    );
    if (entries.length) this.callback(entries, this as unknown as ResizeObserver);
  }
}

const WIDE = 900;
const NARROW = 360;
/** Narrow enough to fold only the project (narrow design at 736 px). */
const MID = COMPOSER_PROJECT_FOLD_MAX_WIDTH;

/** Every kind of pane that can show, and so own, a session. */
const SESSION_HOSTS: readonly { host: string; placement: SurfacePlacement }[] = [
  { host: "main pane", placement: "main" },
  { host: "split", placement: "split" },
  { host: "right region", placement: "rail" },
  { host: "pop-out window", placement: "window" },
];

const openTerminal = vi.fn();
const projects: ProjectMeta[] = [
  { id: "proj-egregore", name: "Egregore" } as ProjectMeta,
  { id: "proj-lens", name: "Lens" } as ProjectMeta,
];

beforeEach(() => {
  hostWidth = 0;
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () =>
      ({
        width: hostWidth,
        height: 40,
        top: 0,
        left: 0,
        right: hostWidth,
        bottom: 40,
        x: 0,
        y: 0,
        toJSON() {},
      }) as DOMRect,
  );
  state.chat.inFlight = false;
  state.chat.stop = vi.fn();
  state.chat.activeSessionMeta = { id: "sess-1", project_id: null };
  state.runtime.projects.list = vi.fn(async () => ({ projects }));
  state.runtime.projects.setSessionProject = vi.fn(async () => true);
  state.layout.openSurface = vi.fn(() => "brief-surface");
  openTerminal.mockReset();
});

afterEach(() => {
  cleanup();
  observers.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A session this pane owns: headed terminal, live context, and the Brief and
 *  project actions of the production native owner for session sess-1. */
function ownedSessionContract(
  ownership: ReturnType<typeof useNativeSessionOwnership>,
  { inFlight = false }: { inFlight?: boolean } = {},
): ChatContract {
  const unavailable = createUnavailableChatAddOns("not available");
  return buildChatContract({
    core: {
      identity: { chatId: "owned-session", scope: "primary", sessionId: "sess-1" },
      transcript: {
        hydrationStatus: "idle",
        messages: [],
        projectionMode: "current_surface",
        rows: [],
        snapshot: null,
        toolCalls: [],
        viewport: null,
      },
      composer: {
        mode: "stream",
        readonly: false,
        submit: vi.fn(),
        stop: state.chat.stop,
        terminalDoor: { label: "Open Observer's terminal", onOpen: openTerminal },
        ...ownership,
      },
      lifecycle: {
        activeSessionMeta: null,
        bootError: null,
        inFlight,
        ready: true,
        status: inFlight ? "running" : "ready",
      },
    },
    addOns: {
      ...unavailable,
      queue: {
        available: true,
        authority: "client",
        pendingMessages: [],
        removeQueuedMessage: state.chat.removeQueuedMessage,
        sendQueuedMessages: state.chat.sendQueuedMessages,
      },
      telemetry: {
        context: { state: "Live", remainingPercent: 64, summary: "72k / 200k tokens used" },
        usage: { state: "Live", windows: [] },
      },
    },
  } as Parameters<typeof buildChatContract>[0]);
}

function SessionComposer({ contract }: { contract: ChatContract }) {
  return (
    <ChatContractProvider contract={contract}>
      <AuxiliaryChatBar>
        <ComposerInput />
      </AuxiliaryChatBar>
    </ChatContractProvider>
  );
}

/** The pane owns session sess-1 through the production native owner. */
function NativeOwnedSession({ inFlight }: { inFlight: boolean }) {
  const ownership = useNativeSessionOwnership({
    sessionId: "sess-1",
    projectId: state.chat.activeSessionMeta.project_id,
  });
  return <SessionComposer contract={ownedSessionContract(ownership, { inFlight })} />;
}

function renderSessionHost(
  placement: SurfacePlacement,
  width: number,
  options: { contract?: ChatContract; inFlight?: boolean } = {},
) {
  hostWidth = width;
  return render(
    <SurfaceFrame
      frameKey={`session-host-${placement}`}
      placement={placement}
      title="Observer"
      policy={() => ({ placement, title: "Observer", handlers: {} })}
    >
      {options.contract ? (
        <SessionComposer contract={options.contract} />
      ) : (
        <NativeOwnedSession inFlight={options.inFlight ?? false} />
      )}
    </SurfaceFrame>,
  );
}

/** The owner opened sess-1's Brief as the rail's inspector tab. */
function expectSessionBriefOpened() {
  expect(state.layout.openSurface).toHaveBeenCalledTimes(1);
  expect(state.layout.openSurface).toHaveBeenCalledWith(
    expect.objectContaining({
      presentation: "inspector",
      regionAffinity: "right",
      sessionId: "sess-1",
      params: { contributionId: "session_brief", sessionId: "sess-1" },
    }),
  );
}

const chromeRow = () => document.querySelector(".lens-composer-chrome") as HTMLElement;
const inBar = () => within(chromeRow());
function openOverflow() {
  const trigger = inBar().getByRole("button", { name: "More session controls" });
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
  return screen.getByTestId("composer-overflow-menu");
}

describeDesigns("every session host reaches every control of its session", (design) => {
  const cases = SESSION_HOSTS.flatMap(({ host, placement }) => [WIDE, MID, NARROW, 0].map((width) => ({ host, placement, width })));
  it.each(cases)("terminal, brief, limits, commands and project in a $host of $width px", async ({ placement, width }) => {
    renderSessionHost(placement, width);
    const folded = design === "today" && width > 0;
    const more = async (name: string) => {
      fireEvent.click(within(openOverflow()).getByTestId(name));
      await waitFor(() => expect(screen.queryByTestId("composer-overflow-menu")).toBeNull());
    };

    if (folded && width === NARROW) await more("composer-overflow-terminal-door");
    else await press(design, "terminal");
    await waitFor(() => expect(openTerminal).toHaveBeenCalledTimes(1));

    await press(design, "brief");
    await waitFor(expectSessionBriefOpened);

    await press(design, "limits");
    const limits = await screen.findByRole("dialog", { name: "Usage limits and context" });
    expect(limits.textContent).toContain("72k / 200k tokens used");
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    if (folded && width <= MID) fireEvent.click(within(openOverflow()).getByTestId("composer-overflow-project-picker"));
    else fireEvent.pointerDown(screen.getByTestId("composer-project-picker"), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Lens" }));
    await waitFor(() => expect(state.runtime.projects.setSessionProject).toHaveBeenCalledWith("sess-1", { project_id: "proj-lens" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    if (folded && width === NARROW) await more("composer-overflow-commands");
    else await press(design, "commands");
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("/"));
  });

  it.each([WIDE, NARROW])("one button is Stop while the box is empty and Send with text, at %i px", (width) => {
    state.chat.inFlight = true;
    renderSessionHost("rail", width, { inFlight: true });
    const slot = within(document.querySelector(".lens-composer-send-slot") as HTMLElement);
    fireEvent.click(slot.getByRole("button", { name: "Stop" }));
    expect(state.chat.stop).toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "next instruction" } });
    expect(slot.getAllByRole("button")).toHaveLength(1);
    expect(slot.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("project and runtime mode are in view or one press away in a narrow host", async () => {
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "agent-lane", scope: "primary" },
      transcript: { rows: [], messages: [] },
      composer: { inFlight: false, submit: vi.fn(), runtimeMode: "headless", workingDirectory: { status: "reported", project: "Egregore", path: "/work/lens" } },
    });
    renderSessionHost("window", NARROW, { contract });
    if (design === "framed") {
      expect(document.querySelector(".lens-composer-under")!.textContent).toBe("Egregore");
      expect((await openComposerMenu()).getByText("Headless")).toBeTruthy();
    } else {
      openOverflow();
      expect(screen.getByTestId("composer-overflow-project-note").textContent).toContain("Egregore");
      expect(screen.getByTestId("composer-overflow-runtime-mode").textContent).toContain("Headless");
    }
  });
});
