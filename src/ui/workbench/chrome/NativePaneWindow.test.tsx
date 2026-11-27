// @vitest-environment jsdom
/**
 * NativePaneWindow must supply the WorkbenchShell provider stack
 * (LayoutStore / LayoutMax / Settings / Navigation) to the detached surface —
 * App.tsx's `?window=pane` branch only mounts runtime/engine/window/session, so
 * a surface calling useNavigation / useLayoutPort / useSettings would otherwise
 * throw and render blank (the live "Detach a chat → blank window" bug).
 *
 * We register a tiny probe pane whose Render reaches for all three providers.
 * If NativePaneWindow doesn't supply them the probe throws, the tree unmounts,
 * and both the titlebar and the probe sentinel disappear.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
import { StrictMode } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { LensRuntimeProvider, createTestRuntime } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { WindowStoreProvider } from "@/stores/workbench/windows";
import { SessionStoreProvider } from "@/stores/session/sessions";
import { registerPaneContribution } from "@/ui/workbench/protocol";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { useLayoutPort } from "@/stores/workbench/layout";
import { useSettings } from "@/stores/workbench/appChrome";
import { NativePaneWindow } from "./NativePaneWindow";

const { toastMock, logInteractionMock } = vi.hoisted(() => ({
  toastMock: vi.fn(),
  logInteractionMock: vi.fn(),
}));

vi.mock("@/stores/toasts", () => ({
  toast: toastMock,
}));

vi.mock("@/lib/interactionLog", () => ({
  logInteraction: logInteractionMock,
}));

const railSpy = vi.hoisted(()=>vi.fn());
vi.mock("@/plugin/taskDiscussionSideOpen",async original=>({...await original<object>(),openTaskTab:railSpy}));
vi.mock("@/ui/extensions/action-board/ActionBoardSurface",()=>({ActionBoardTicketDetail:({taskId}:{taskId:string})=><div data-testid="native-ticket-details">Ticket {taskId}</div>}));
vi.mock("@/ui/extensions/action-board/actionBoardTicketCue",()=>({useTicketOpenCue:()=>{}}));

function TicketProbe() {
  const contract=createChatPlaneContract().buildConversation({identity:{chatId:"native-test",scope:"primary"},transcript:{rows:[],messages:[]},composer:{inFlight:false,submit(){}}});
  return <ChatPanel contract={contract} transcriptReady={false} transcriptFallback={<ReferenceText text="Read T-242"/>}/>;
}
registerPaneContribution({id:"test-detached-ticket",kind:"native",title:"Ticket probe",Render:TicketProbe});

function ProviderProbe(props: PaneContributionRenderProps) {
  // All three live ONLY in the WorkbenchShell stack that NativePaneWindow now
  // mounts; any missing provider throws here.
  useNavigation();
  useLayoutPort();
  useSettings();
  return (
    <div
      data-chat-binding={props.pane.chatBinding?.resolverId ?? "missing"}
      data-testid="probe-rendered"
      data-surface-id={props.contract?.identity.surfaceId}
    >
      <output data-testid="instance-state">{JSON.stringify(props.contract?.instanceState.snapshot)}</output>
      <button onClick={() => props.contract?.instanceState.patch({ activeTabId: "second" })}>Select second</button>
      <button onClick={() => props.contract?.instanceState.reset()}>Reset state</button>
    </div>
  );
}

registerPaneContribution({
  id: "test-detached-probe",
  kind: "native",
  title: "Probe",
  instanceState: { create: () => ({ tabs: [], activeTabId: null }) },
  Render: ProviderProbe,
});

// The scaffold state store subscribes via the frontend bus (subscribeBusKind),
// not the runtime, so the bare test runtime needs no scaffold stub here.
const runtime = createTestRuntime();

function PaneAppProviders({ children, runtimeOverride=runtime }: { children: React.ReactNode; runtimeOverride?: typeof runtime }) {
  // Mirrors App.tsx's `?window=pane` branch: runtime + engine + window + session.
  return (
    <LensRuntimeProvider runtime={runtimeOverride}>
      <WorkbenchEngineProvider>
        <WindowStoreProvider>
          <SessionStoreProvider>{children}</SessionStoreProvider>
        </WindowStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  );
}

it("shows a ticket popup in a detached pane instead of opening an invisible ephemeral rail",async()=>{
  vi.stubGlobal("ResizeObserver",class{observe(){}disconnect(){}});
  railSpy.mockClear();
  const rt=createTestRuntime({projects:{lookupRef:async()=>({ref:"T-242",kind:"task",task:{id:"task-242",ref:"T-242",title:"Fixture",status:"todo",egregoreProjectId:"p1",createdAt:1,updatedAt:1}})}}as never);
  window.history.replaceState({},"","/?window=pane&pane=test-detached-ticket&title=Ticket");
  try {
    render(<PaneAppProviders runtimeOverride={rt}><NativePaneWindow/></PaneAppProviders>);
    fireEvent.click(await screen.findByRole("button",{name:"T-242"}));
    expect(await screen.findByRole("dialog",{name:"T-242"})).toBeTruthy();
    expect(screen.getByTestId("native-ticket-details").textContent).toContain("task-242");
    expect(railSpy).not.toHaveBeenCalled();
  } finally {
    cleanup();
    vi.unstubAllGlobals();
  }
});

describe("NativePaneWindow isolated provider stack", () => {
  it("review: a temporary lookup failure has a visible result in detached chat", async () => {
    vi.stubGlobal("ResizeObserver",class{observe(){}disconnect(){}});
    railSpy.mockClear();
    resetReferenceDataForTests();
    const rt=createTestRuntime({projects:{lookupRef:vi.fn().mockRejectedValue(new Error("temporarily unavailable"))}} as never);
    window.history.replaceState({},"","/?window=pane&pane=test-detached-ticket&title=Ticket");
    try {
      render(<PaneAppProviders runtimeOverride={rt}><NativePaneWindow/></PaneAppProviders>);
      fireEvent.click(await screen.findByRole("button",{name:"T-242"}));
      await waitFor(()=>expect(Boolean(railSpy.mock.calls.length || screen.queryByRole("dialog") || screen.queryByRole("alert") || toastMock.mock.calls.length)).toBe(true));
      expect(railSpy).not.toHaveBeenCalled();
      expect(Boolean(screen.queryByRole("dialog") || screen.queryByRole("alert") || toastMock.mock.calls.length)).toBe(true);
    } finally { cleanup();vi.unstubAllGlobals(); }
  });

  it("retries a failed detached ticket lookup in place", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    resetReferenceDataForTests();
    railSpy.mockClear();
    const lookupRef = vi.fn()
      .mockRejectedValueOnce(new Error("temporarily unavailable"))
      .mockResolvedValue({ref:"T-242",kind:"task",task:{id:"task-242",ref:"T-242",title:"Fixture",status:"todo",egregoreProjectId:"p1",createdAt:1,updatedAt:1}});
    const rt = createTestRuntime({projects:{lookupRef}} as never);
    window.history.replaceState({}, "", "/?window=pane&pane=test-detached-ticket&title=Ticket");
    try {
      render(<PaneAppProviders runtimeOverride={rt}><NativePaneWindow /></PaneAppProviders>);
      fireEvent.click(await screen.findByRole("button", {name:"T-242"}));
      const failed = await screen.findByRole("dialog", {name:"Ticket T-242"});
      expect(failed.textContent).toContain("Could not load T-242");
      fireEvent.click(screen.getByRole("button", {name:"Retry T-242"}));
      expect(await screen.findByRole("dialog", {name:"T-242"})).toBeTruthy();
      expect(screen.getByTestId("native-ticket-details").textContent).toContain("task-242");
      expect(railSpy).not.toHaveBeenCalled();
    } finally { cleanup(); vi.unstubAllGlobals(); }
  });

  it("does not offer an invisible right rail from a detached ticket menu", async () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    resetReferenceDataForTests();
    const rt = createTestRuntime({projects:{lookupRef:async()=>({ref:"T-242",kind:"task",task:{id:"task-242",ref:"T-242",egregoreProjectId:"p1"}})}} as never);
    window.history.replaceState({}, "", "/?window=pane&pane=test-detached-ticket&title=Ticket");
    try {
      render(<PaneAppProviders runtimeOverride={rt}><NativePaneWindow /></PaneAppProviders>);
      fireEvent.contextMenu(await screen.findByRole("button", {name:"T-242"}));
      await screen.findByRole("menu");
      expect(screen.queryByRole("menuitem", {name:"Open in right rail"})).toBeNull();
      expect(screen.getByRole("menuitem", {name:"Open in overlay"})).toBeTruthy();
    } finally { cleanup(); vi.unstubAllGlobals(); }
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    toastMock.mockReset();
    logInteractionMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("supplies Navigation/Layout/Settings to the detached surface", () => {
    window.history.replaceState(
      {},
      "",
      "/?window=pane&pane=test-detached-probe&title=Probe",
    );
    render(
      <PaneAppProviders>
        <NativePaneWindow />
      </PaneAppProviders>,
    );
    // The window chrome rendered (the tree did not crash) ...
    expect(document.querySelector(".lens-shell-pane-titlebar")).not.toBeNull();
    // ... and the probe surface mounted (all three providers were present).
    expect(screen.getByTestId("probe-rendered")).toBeTruthy();
  });

  it("preserves chatBinding in a detached pane window", () => {
    window.history.replaceState(
      {},
      "",
      "/?window=pane&pane=test-detached-probe&title=Bound&chatBinding=" +
        encodeURIComponent(
          JSON.stringify({
            resolverId: "lens.example.conversation",
            target: { target: "side" },
          }),
        ),
    );

    render(
      <PaneAppProviders>
        <NativePaneWindow />
      </PaneAppProviders>,
    );

    expect(screen.getByTestId("probe-rendered").getAttribute("data-chat-binding"))
      .toBe("lens.example.conversation");
  });

  it("hydrates the transferred identity and state into a mutable isolated engine record", () => {
    const snapshot = { tabs: ["first", "second"], activeTabId: "first" };
    const transfer = encodeURIComponent(JSON.stringify({ surfaceId: "browser-original", snapshot }));
    window.history.replaceState({}, "", "/?window=pane&pane=test-detached-probe#surfaceState=" + transfer);
    render(<StrictMode><PaneAppProviders><NativePaneWindow /></PaneAppProviders></StrictMode>);

    expect(screen.getByTestId("probe-rendered").getAttribute("data-surface-id")).toBe("browser-original");
    expect(JSON.parse(screen.getByTestId("instance-state").textContent!)).toEqual(snapshot);
    expect(window.location.hash).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Select second" }));
    expect(JSON.parse(screen.getByTestId("instance-state").textContent!)).toEqual({ ...snapshot, activeTabId: "second" });
    fireEvent.click(screen.getByRole("button", { name: "Reset state" }));
    expect(JSON.parse(screen.getByTestId("instance-state").textContent!)).toEqual({ tabs: [], activeTabId: null });
  });

  it("fails visibly rather than rendering empty state for an invalid transfer", async () => {
    window.history.replaceState({}, "", "/?window=pane&pane=test-detached-probe#surfaceState=broken-json");
    render(<PaneAppProviders><NativePaneWindow /></PaneAppProviders>);
    expect(screen.getByRole("alert").textContent).toContain("Could not restore detached window state");
    expect(screen.queryByTestId("probe-rendered")).toBeNull();
    expect(window.location.hash).toBe("");
    await waitFor(() => expect(toastMock).toHaveBeenCalled());
  });

  it("surfaces rejected native pane window commands", async () => {
    vi.spyOn(runtime.windows, "runNativeWindowCommand").mockRejectedValueOnce(
      new Error("native bridge unavailable"),
    );
    window.history.replaceState(
      {},
      "",
      "/?window=pane&pane=test-detached-probe&title=Probe",
    );

    render(
      <PaneAppProviders>
        <NativePaneWindow />
      </PaneAppProviders>,
    );

    fireEvent.click(screen.getByRole("button", { name: /close/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith({
        kind: "error",
        message: "Could not close window. native bridge unavailable",
      });
    });
    expect(logInteractionMock).toHaveBeenCalledWith(
      "native-window",
      "window-close:error",
      expect.objectContaining({
        command: "close",
        frame: "native-pane",
        error: "Error: native bridge unavailable",
      }),
    );
  });
});
