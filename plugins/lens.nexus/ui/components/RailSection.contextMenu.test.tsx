// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "../plugin-api";
import { NexusStore, type NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { makeRailSection } from "./RailSection";
import { useAgentSheetIntent } from "../agentSheetIntent";
import { resetJobRolesStoreForTest } from "@/stores/workbench/appChrome/jobRolesSettings";

beforeEach(() => {
  window.localStorage.clear();
  resetJobRolesStoreForTest();
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  resetJobRolesStoreForTest();
});

const snapshot: NexusSnapshot = {
  status: { configured: true, connected: true },
  threads: [],
  members: [
    {
      agentId: "a_drafter",
      name: "drafter",
      sessionId: "s_drafter0001",
      agent: "codex",
      role: "review",
      presence: "online",
      currentWork: null,
    },
  ],
  runtimes: [],
  avatars: new Map(),
  conversationRevisions: {},
  errors: {},
  loading: false,
};

function makeUi({
  renameAgent = vi.fn().mockResolvedValue("apollo"),
  setAgentJobRole = vi.fn().mockResolvedValue(undefined),
  killAgent = vi.fn().mockResolvedValue(undefined),
  deleteAgent = vi.fn().mockResolvedValue(undefined),
  customSnapshot = snapshot,
} = {}) {
  const openAgentSession = vi.fn();
  const ui = {
    store: {
      getSnapshot: () => customSnapshot,
      subscribe: () => () => {},
      refresh: vi.fn(),
    },
    ctx: {
      storage: {
        get: (_key: string, fallback: unknown) => fallback,
        set: vi.fn(),
      },
      fail: vi.fn(),
    },
    onArchiveChange: () => () => {},
    archivedThreadNames: () => new Set<string>(),
    openConversation: vi.fn(),
    openAgentSession,
    renameAgent,
    setAgentJobRole,
    killAgent,
    deleteAgent,
  } as unknown as NexusUi;
  return { ui, openAgentSession, renameAgent, setAgentJobRole, killAgent, deleteAgent };
}

function agentButton() {
  return screen.getByRole("button", { name: /drafter/i });
}

async function chooseRename() {
  fireEvent.contextMenu(agentButton(), { clientX: 72, clientY: 144 });
  const item = await screen.findByRole("menuitem", { name: "Rename agent" });
  fireEvent.click(item);
}

describe("Nexus agent context actions", () => {
  it("opens the menu when a row is held on the phone, with the settings of exactly that live agent in it", async () => {
    const gatewayUrl = "https://example.test";
    const scope = { gatewayUrl, sessionId: "s_drafter0001", agentId: "a_drafter" };
    const open = vi.fn();
    function Lane({ epoch, node }: { epoch: number; node?: string }) {
      useAgentSheetIntent({ ...scope, node }, epoch, open);
      return null;
    }
    document.documentElement.dataset.lensMobile = "1";
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    vi.stubGlobal("PointerEvent", class extends MouseEvent { pointerId = 1; });
    try {
      const customSnapshot = {
        ...snapshot, status: { ...snapshot.status!, gatewayUrl }, sourceEpoch: 3, rosterEpoch: 3,
      };
      const { ui, openAgentSession } = makeUi({ customSnapshot });
      const Rail = makeRailSection(ui);
      render(<Rail />);
      vi.useFakeTimers();
      const row = agentButton();
      fireEvent.pointerDown(row, { button: 0, clientY: 20 });
      fireEvent.pointerMove(row, { clientY: 80 });
      fireEvent.pointerCancel(row);
      act(() => vi.advanceTimersByTime(800));
      expect(openAgentSession).not.toHaveBeenCalled();
      const settings = () => {
        fireEvent.pointerDown(row, { button: 0 });
        act(() => vi.advanceTimersByTime(800));
        fireEvent.pointerUp(row);
        // The finger lifts over an entry of the menu that has just opened under it.
        fireEvent.click(screen.getByRole("menuitem", { name: "Open" }), { detail: 1 });
        return screen.getByRole("menuitem", { name: "Agent settings" });
      };
      // A source switch between the hold and the choice must not retarget.
      const stale = settings();
      expect(screen.queryByRole("menuitem", { name: "Open tab" })).toBeNull();
      expect(screen.queryByRole("menuitem", { name: "Open in rail" })).toBeNull();
      expect(screen.getByRole("menuitem", { name: "Rename agent" })).toBeTruthy();
      customSnapshot.sourceEpoch = customSnapshot.rosterEpoch = 4;
      fireEvent.click(stale);
      act(() => vi.advanceTimersByTime(800));
      expect(openAgentSession).not.toHaveBeenCalled();
      customSnapshot.sourceEpoch = customSnapshot.rosterEpoch = 3;
      fireEvent.click(settings());
      act(() => vi.advanceTimersByTime(800));
      expect(openAgentSession).toHaveBeenCalledExactlyOnceWith("drafter", scope);
      const lane = render(<Lane epoch={2} />);
      lane.rerender(<Lane epoch={3} node="remote" />);
      expect(open).not.toHaveBeenCalled();
      lane.rerender(<Lane epoch={3} />);
      lane.rerender(<Lane epoch={3} />);
      expect(open).toHaveBeenCalledTimes(1);
      fireEvent.pointerDown(row, { button: 0 });
      fireEvent.pointerUp(row);
      fireEvent.click(row, { detail: 1 });
      expect(openAgentSession).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenCalledTimes(1);
      vi.useRealTimers();
      fireEvent.click(screen.getByLabelText("More agent actions"));
      expect(await screen.findByRole("menuitem", { name: "Rename agent" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
      delete document.documentElement.dataset.lensMobile;
      vi.unstubAllGlobals();
    }
  });
  it("opens the shared context menu without opening the agent session", async () => {
    const { ui, openAgentSession } = makeUi();
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.contextMenu(agentButton(), { clientX: 72, clientY: 144 });

    expect(
      await screen.findByRole("menuitem", { name: "Open" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("menuitem", { name: "Open in rail" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("menuitem", { name: "Rename agent" }),
    ).toBeTruthy();
    expect(screen.getByRole("menuitem", { name: "Kill runtime" })).toBeTruthy();
    expect(
      screen.getByRole("menuitem", { name: "Delete agent…" }),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("menuitem", { name: "Delete agent…" })
        .getAttribute("data-variant"),
    ).toBe("destructive");
    expect(openAgentSession).not.toHaveBeenCalled();
  });

  it("renames by stable agent id and commits with Enter", async () => {
    const { ui, renameAgent } = makeUi();
    const Rail = makeRailSection(ui);
    render(<Rail />);

    await chooseRename();
    const input = screen.getByRole("textbox", { name: "Rename drafter" });
    fireEvent.change(input, { target: { value: "apollo" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await vi.waitFor(() => {
      expect(renameAgent).toHaveBeenCalledWith("a_drafter", "drafter", "apollo");
    });
  });

  it("keeps the editor open and surfaces a daemon rejection", async () => {
    const renameAgent = vi
      .fn()
      .mockRejectedValue(new Error("name already bound"));
    const { ui } = makeUi({ renameAgent });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    await chooseRename();
    const input = screen.getByRole("textbox", { name: "Rename drafter" });
    fireEvent.change(input, { target: { value: "apollo" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect((await screen.findByRole("alert")).textContent).toContain(
      "name already bound",
    );
    expect(screen.getByRole("textbox", { name: "Rename drafter" })).toBeTruthy();
  });

  it("cancels inline rename with Escape", async () => {
    const { ui, renameAgent } = makeUi();
    const Rail = makeRailSection(ui);
    render(<Rail />);

    await chooseRename();
    const input = screen.getByRole("textbox", { name: "Rename drafter" });
    fireEvent.change(input, { target: { value: "apollo" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(renameAgent).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox", { name: "Rename drafter" })).toBeNull();
    expect(agentButton()).toBeTruthy();
  });

  it("confirms kill by stable agent id without opening the session", async () => {
    const { ui, killAgent, openAgentSession } = makeUi();
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.contextMenu(agentButton());
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Kill runtime" }),
    );
    expect(killAgent).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "Kill drafter's runtime?" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Kill runtime" }));

    await vi.waitFor(() => expect(killAgent).toHaveBeenCalledWith("a_drafter"));
    expect(openAgentSession).not.toHaveBeenCalled();
  });

  it("submits a lifecycle action at most once while it is pending", async () => {
    let finish: (() => void) | undefined;
    const killAgent = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { ui } = makeUi({ killAgent });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.contextMenu(agentButton());
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Kill runtime" }),
    );
    const confirm = screen.getByRole("button", { name: "Kill runtime" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    expect(killAgent).toHaveBeenCalledOnce();
    finish?.();
  });

  it("requires confirmation before deleting by stable agent id", async () => {
    const { ui, deleteAgent } = makeUi();
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.contextMenu(agentButton());
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Delete agent…" }),
    );
    expect(deleteAgent).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Delete drafter?" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(deleteAgent).not.toHaveBeenCalled();

    fireEvent.contextMenu(agentButton());
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Delete agent…" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete agent" }));

    await vi.waitFor(() =>
      expect(deleteAgent).toHaveBeenCalledWith("a_drafter", "drafter"),
    );
  });

  it("keeps a rejected lifecycle action visible", async () => {
    const killAgent = vi.fn().mockRejectedValue(new Error("runtime is locked"));
    const { ui } = makeUi({ killAgent });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.contextMenu(agentButton());
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Kill runtime" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Kill runtime" }));

    expect(await screen.findByText(/runtime is locked/)).toBeTruthy();
    expect(
      screen.getByRole("dialog", { name: "Kill drafter's runtime?" }),
    ).toBeTruthy();
  });

  it("retires an open delete confirmation when same-Gateway sourceGeneration rotates and blocks raced Confirm", async () => {
    let sourceGeneration = "gen-1";
    const deleteAgent = vi.fn().mockResolvedValue(undefined);
    const deleteAgentConfirmed = vi.fn().mockResolvedValue(undefined);
    const storeCtx = {
      manifest: { id: "lens.nexus", name: "Nexus", version: "0.0.1" },
      backend: {
        invoke: vi.fn(async (verb: string) => {
          if (verb === "status") {
            return {
              configured: true,
              connected: true,
              gatewayUrl: "http://g",
              writeAuthenticated: true,
              localOperatorName: "principal",
              localOperatorProject: "default",
              sourceGeneration,
            };
          }
          if (verb === "threads") return { threads: [] };
          if (verb === "members") return { members: snapshot.members };
          if (verb === "runtimes") return { runtimes: [] };
          return undefined;
        }),
      },
      fail: vi.fn(),
    } as unknown as PluginContext;
    const store = new NexusStore(storeCtx);
    await store.refresh();

    const ui = {
      store,
      ctx: {
        storage: {
          get: (_key: string, fallback: unknown) => fallback,
          set: vi.fn(),
        },
        fail: vi.fn(),
      },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: vi.fn(),
      openAgentSession: vi.fn(),
      renameAgent: vi.fn(),
      killAgent: vi.fn(),
      deleteAgent,
      deleteAgentConfirmed,
    } as unknown as NexusUi;

    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.contextMenu(agentButton());
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Delete agent…" }),
    );
    expect(screen.getByRole("dialog", { name: "Delete drafter?" })).toBeTruthy();
    const confirmBtn = screen.getByRole("button", { name: "Delete agent" });

    // Simulate a same-Gateway explicit sign-in rotating sourceGeneration with
    // identical gatewayUrl, writeAuthenticated, and localOperator fields.
    await act(async () => {
      sourceGeneration = "gen-2";
      await store.refresh();
    });

    // Even if Confirm is clicked before or during retirement, prior consent
    // cannot dispatch under the new credential.
    fireEvent.click(confirmBtn);
    expect(deleteAgent).not.toHaveBeenCalled();
    expect(deleteAgentConfirmed).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Delete drafter?" })).toBeNull();
    });
  });

  it("assigns and clears jobRole via the Job role submenu without adding role pills to rail rows", async () => {
    const setAgentJobRole = vi.fn().mockResolvedValue(undefined);
    const { ui } = makeUi({ setAgentJobRole });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    const btn = agentButton();
    expect(btn.querySelector(".nx-lane-tag")).toBeNull();

    fireEvent.contextMenu(btn, { clientX: 72, clientY: 144 });
    const jobRoleTrigger = await screen.findByRole("menuitem", { name: "Job role" });
    fireEvent.pointerMove(jobRoleTrigger);
    fireEvent.click(jobRoleTrigger);

    const reviewerOption = await screen.findByRole("menuitem", { name: "Reviewer" });
    fireEvent.click(reviewerOption);
    await vi.waitFor(() => {
      expect(setAgentJobRole).toHaveBeenCalledWith("a_drafter", "reviewer", undefined);
    });
  });

  it("refuses jobRole assignment via mutable name when durable agentId is missing", async () => {
    const setAgentJobRole = vi.fn().mockResolvedValue(undefined);
    const noIdSnapshot: NexusSnapshot = {
      ...snapshot,
      members: [
        {
          agentId: undefined,
          name: "drafter",
          sessionId: "s_drafter0001",
          agent: "codex",
          role: "review",
          presence: "online",
          currentWork: null,
        },
      ],
    };
    const { ui } = makeUi({ setAgentJobRole, customSnapshot: noIdSnapshot });
    const Rail = makeRailSection(ui);
    render(<Rail />);

    fireEvent.contextMenu(agentButton(), { clientX: 72, clientY: 144 });
    expect(await screen.findByRole("menuitem", { name: "Rename agent" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Job role" })).toBeNull();
    expect(setAgentJobRole).not.toHaveBeenCalled();
  });
});
