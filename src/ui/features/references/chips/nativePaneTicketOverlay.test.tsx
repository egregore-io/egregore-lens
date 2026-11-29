// @vitest-environment jsdom
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { ReferenceText } from "@/ui/features/references/ReferenceLink";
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
import { NativePaneWindow } from "@/ui/workbench/chrome/NativePaneWindow";

const { toastMock } = vi.hoisted(() => ({
  toastMock: vi.fn(),
}));

vi.mock("@/stores/toasts", () => ({
  toast: toastMock,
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

describe("NativePaneWindow detached ticket overlay", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    toastMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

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
});
