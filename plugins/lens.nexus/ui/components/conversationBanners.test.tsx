// @vitest-environment jsdom
// T-631: Conversation error and recording banners must be dismissible,
// deduplicated, and placed inside ChatPanel's header slot below the floating
// app header (never clipped behind it).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import type { LayoutPort } from "@/ports";
import { DEFAULT_HEADER_CHROME } from "@/ui/workbench/contracts";
import { TileFrame } from "@/ui/workbench/layout/TileFrame";
import { TiledRegion } from "@/ui/workbench/layout/TiledRegion";
import {
  createDefaultLayout,
  createIdFactory,
  splitSurface,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import {
  agentLifecycleTargetKey,
  type AgentLifecycleOperation,
} from "../agentLifecycle";
import { makeConversation } from "./Conversation";
import { retireIdleRuntimeWatchesForTests } from "../runtimeWatchHub";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import type { ReactNode } from "react";

/** A chat seated in the right rail's frame (T-910 story 2: the inset comes
 *  from the frame it sits in, never from a placement-derived "side" role). */
function InRail({ children }: { children: ReactNode }) {
  return (
    <SurfaceFrame
      frameKey="rail-chat"
      placement="rail"
      title="one"
      policy={() => ({ placement: "rail", title: "one", handlers: {} })}
    >
      {children}
    </SurfaceFrame>
  );
}
import {
  bannerDismissKey,
  formatLoadErrorBanner,
  formatModelRetryBanner,
  formatRecordingWarningBanner,
  pruneDismissedCategory,
  recordingWarningErrorDetail,
  resolveConversationBanners,
} from "./conversationBanners";
import { NewChannelModal, formatNewChannelError } from "./NewChannelModal";
import { NexusUi } from "../runtime";
import type { NexusRuntime } from "../model";
import type { PluginContext } from "../plugin-api";

vi.mock("@/stores/ai/providers", () => ({
  useProviderPort: () => ({ listProviders: async () => ({ groups: [] }) }),
}));

const authority = { agentId: "agent", sessionId: "session" };
const disposers: Array<() => void> = [];

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function mountConversation(options: {
  warning?: string | null;
  historyError?: string | null;
  lifecycle?: { id: string; startedAt: number };
} = {}) {
  let currentWarning: string | null = options.warning ?? null;
  let currentHistoryError: string | null = options.historyError ?? null;
  let fleet: NexusRuntime[] = [];
  let watchId: string | undefined;
  let consumeWatch: ((event: unknown) => void) | undefined;
  let consumeSessionStream: ((event: unknown) => void) | undefined;
  let transcriptSeq = 0;
  const ctx = {
    backend: {
      invoke: vi.fn(async (verb: string, args?: { watchId?: string }) => {
        if (verb === "status") {
          return {
            configured: true,
            connected: true,
            writeAuthenticated: true,
            gatewayUrl: "http://gateway",
            recordingMode: "gateway",
            ...(options.lifecycle ? { agentLifecycleAuthorized: true } : {}),
          };
        }
        if (verb === "members") {
          return {
            members: [{ name: "one", ...authority, agent: "claude", presence: "online" }],
          };
        }
        if (verb === "threads") return { threads: [] };
        if (verb === "runtimes") return { runtimes: fleet };
        if (verb === "runtime_watch") watchId = args?.watchId;
        if (verb === "agent_lifecycle_submit") {
          return { commandId: "cmd_watch", status: "pending", createdAt: 100, revision: 1, seq: 1 };
        }
        if (verb === "agent_lifecycle_status") {
          return {
            ...authority,
            commandId: "cmd_watch",
            action: "restart",
            phase: "resumed",
            revision: 2,
            reboundIncarnation: options.lifecycle,
          };
        }
        if (verb === "observe_tail") {
          return {
            events: [{ id: "live-1", role: "agent", when: 2, text: "live reply" }],
            turnActive: false,
          };
        }
        if (verb === "session_transcript") {
          if (currentHistoryError) throw new Error(currentHistoryError);
          return {
            events: [{ id: "saved-1", role: "agent", when: 1, text: "saved reply" }],
            recording_warning: currentWarning,
          };
        }
        if (verb === "history") return { messages: [] };
        return {};
      }),
    },
    events: {
      on: (channel: string, handler: (event: unknown) => void) => {
        if (channel === "session-stream") {
          consumeSessionStream = handler;
          return Object.assign(() => {
            consumeSessionStream = undefined;
          }, { ready: Promise.resolve() });
        }
        if (channel !== "runtime-snapshot" || !options.lifecycle) return () => {};
        consumeWatch = handler;
        return Object.assign(() => {
          consumeWatch = undefined;
        }, { ready: Promise.resolve() });
      },
    },
    storage: { get: (_key: string, fallback: unknown) => fallback, set: async () => {} },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  disposers.push(() => ui.dispose());
  await ui.store.refresh();
  const Conversation = makeConversation(ui);
  const view = render(
    <Conversation
      params={{ mode: "session", target: "one", ...authority }}
      active
      updateParams={() => {}}
    />,
  );
  await act(async () => {});
  return {
    ui,
    view,
    invoke: ctx.backend.invoke,
    setFleet: (rows: NexusRuntime[]) => {
      fleet = rows;
    },
    emitWatch: (row: NexusRuntime) => {
      expect(watchId).toBeTruthy();
      const base = {
        watchId,
        gatewayUrl: "http://gateway",
        agentId: authority.agentId,
        connectionGeneration: 1,
        subscriptionId: "one",
      };
      consumeWatch!({ ...base, kind: "connecting" });
      consumeWatch!({
        ...base,
        kind: "frame",
        frame: {
          t: "runtime.snapshot",
          agentId: authority.agentId,
          subscriptionId: "one",
          sequence: 1,
          runtimes: [row],
        },
      });
    },
    setWarning: (next: string | null) => {
      currentWarning = next;
    },
    setHistoryError: (next: string | null) => {
      currentHistoryError = next;
    },
    pushTranscriptUpdate: async () => {
      expect(consumeSessionStream).toBeTypeOf("function");
      transcriptSeq += 1;
      await act(async () => {
        consumeSessionStream!({
          op: "transcript_updated",
          session: "one",
          laneKey: ui.sessionLaneKey("one", authority),
          agentId: authority.agentId,
          runtimeSessionId: authority.sessionId,
          gateway: "http://gateway",
          latestSeq: transcriptSeq,
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    },
  };
}

describe("conversationBanners helpers", () => {
  it("avoids repeating prefixes or identical detail strings within a banner", () => {
    expect(formatRecordingWarningBanner("retained predecessor")).toEqual({
      primary: "Recording paused — saved history remains available.",
      detail: "retained predecessor",
    });
    expect(
      formatRecordingWarningBanner("Recording paused — saved history remains available."),
    ).toEqual({
      primary: "Recording paused — saved history remains available.",
      detail: null,
    });
    expect(formatRecordingWarningBanner("Recording paused: disk full")).toEqual({
      primary: "Recording paused: disk full",
      detail: null,
    });
    expect(
      formatLoadErrorBanner("Could not load history for one", "Could not load history for one."),
    ).toEqual({
      message: "Could not load history for one",
      detail: null,
    });
    expect(formatModelRetryBanner("unknown model", "unknown model")).toBe(
      "Model application failed: unknown model",
    );
    expect(formatModelRetryBanner("unknown model", "gateway timeout")).toBe(
      "Model application failed: unknown model — gateway timeout",
    );
  });

  it("deduplicates banners sharing the same error detail and binds dismissal across collapsed duplicates", () => {
    const recKey = bannerDismissKey("lane-a", "recording-warning", "PACT recording stopped");
    const errKey = bannerDismissKey("lane-a", "load-error", "Could not load\nPACT recording stopped");
    const candidates = [
      {
        id: "recording-warning",
        dismissKey: recKey,
        fullText: "Recording paused — saved history remains available. PACT recording stopped",
        errorDetail: "PACT recording stopped",
        priority: 10,
      },
      {
        id: "load-error",
        dismissKey: errKey,
        fullText: "Could not load history for one PACT recording stopped",
        errorDetail: "PACT recording stopped",
        priority: 30,
      },
    ];

    const first = resolveConversationBanners(candidates, new Set());
    expect(first).toHaveLength(1);
    expect(first[0].banner.id).toBe("load-error");
    expect(new Set(first[0].dismissKeys)).toEqual(new Set([recKey, errKey]));

    const afterDismiss = resolveConversationBanners(candidates, new Set(first[0].dismissKeys));
    expect(afterDismiss).toHaveLength(0);

    // Clearing load-error after recovery leaves the already-dismissed recording warning suppressed
    // until recording recovers too.
    const afterLoadRecovery = pruneDismissedCategory(
      new Set(first[0].dismissKeys),
      "lane-a",
      "load-error",
    );
    expect(resolveConversationBanners([candidates[0]], afterLoadRecovery)).toHaveLength(0);
    const afterRecordingRecovery = pruneDismissedCategory(
      afterLoadRecovery,
      "lane-a",
      "recording-warning",
    );
    expect(resolveConversationBanners([candidates[0]], afterRecordingRecovery)).toHaveLength(1);
  });
});

describe("mounted Nexus Conversation banners", () => {
  it("review: closing the busy runtime watch releases equal-revision settlement to fleet", async () => {
    const incarnation = { id: `ri_${"b".repeat(64)}`, startedAt: 200 };
    const { ui, view, invoke, setFleet, emitWatch } = await mountConversation({ lifecycle: incarnation });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("runtime_watch", expect.anything(), { read: true }));
    const rebound: NexusRuntime = {
      agentId: authority.agentId,
      runtimeId: authority.sessionId,
      active: true,
      presence: "online",
      harness: "claude",
      startedAt: 100,
      incarnation,
      incarnationRevision: 2,
    };
    act(() => emitWatch({ ...rebound, presence: "busy" }));
    await act(async () => {
      await ui.runAgentLifecycleAction({ ...authority, name: "one", agent: "claude", kind: "agent" }, "restart");
    });
    const current = () => ui.agentLifecycle.getOperation("http://gateway", authority.agentId, authority.sessionId);
    await waitFor(() => expect(current()?.phase).toBe("resumed"));
    view.unmount();
    // T-910 r2: the lane's shared watch lingers briefly for the next
    // consumer, then closes (and unwatches).
    retireIdleRuntimeWatchesForTests(ui.ctx);
    expect(invoke).toHaveBeenCalledWith("runtime_unwatch", expect.anything(), { cleanup: expect.anything() });
    setFleet([rebound]);
    await act(async () => {
      await ui.store.refresh();
    });
    expect(ui.store.getSnapshot().runtimesAuthoritative).toBe(true);
    expect(ui.store.getSnapshot().runtimes).toEqual([rebound]);
    expect(current()).toBeNull();
  });

  it("pins recording and error banners inside ChatPanel's header slot below the app header", async () => {
    const { view } = await mountConversation({ warning: "Gateway recording gap: source_gap" });
    const banner = screen.getByTestId("recording-warning-banner");
    const headerSlot = view.container.querySelector(".lens-chat-panel-header") as HTMLElement | null;
    expect(headerSlot).not.toBeNull();
    expect(headerSlot!.contains(banner)).toBe(true);
    expect(headerSlot!.style.top).toBe("48px");
  });

  it("dismisses recording warning and reappears on a distinct warning or after recovery", async () => {
    const mounted = await mountConversation({ warning: "retained predecessor" });

    expect(screen.getByTestId("recording-warning-banner")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss recording warning" }));
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();

    // Another refresh with the exact same warning stays dismissed.
    await mounted.pushTranscriptUpdate();
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();

    // A genuinely different warning reappears.
    mounted.setWarning("disk full");
    await mounted.pushTranscriptUpdate();
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("disk full");

    // Dismissing then recovering (null) allows a later recurrence to reappear.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss recording warning" }));
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
    mounted.setWarning(null);
    await mounted.pushTranscriptUpdate();
    mounted.setWarning("disk full");
    await mounted.pushTranscriptUpdate();
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("disk full");
  });

  it("dismisses load errors and deduplicates identical recording + history errors without revealing a copy on dismiss", async () => {
    const mounted = await mountConversation({ warning: "PACT recording stopped: uncertain seal" });
    expect(screen.getByTestId("recording-warning-banner")).toBeTruthy();

    // Now a background history load fails with the EXACT same underlying error detail.
    mounted.setHistoryError("PACT recording stopped: uncertain seal");
    await mounted.pushTranscriptUpdate();

    // Only ONE banner should render (the higher-priority load-error alert carrying Retry history),
    // never both recording-warning-banner and nx-conversation-error stacked.
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("PACT recording stopped: uncertain seal");
    const headerSlot = mounted.view.container.querySelector(".lens-chat-panel-header") as HTMLElement;
    expect(headerSlot.contains(alert)).toBe(true);

    // Dismissing the deduplicated banner clears both so the recording copy does NOT pop up underneath.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
  });

  it("dismisses queue authority warnings and reappears after restore + re-degradation", async () => {
    const mounted = await mountConversation();
    const laneKey = mounted.ui.sessionLaneKey("one", authority);
    act(() => {
      mounted.ui.sessionStream.apply({
        session: "one",
        laneKey,
        op: "queue_authority",
        available: false,
        phase: "events",
        error: "event page poll failed",
      });
    });

    const banner = screen.getByTestId("queue-authority-banner");
    const headerSlot = mounted.view.container.querySelector(".lens-chat-panel-header") as HTMLElement;
    expect(headerSlot.contains(banner)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss queue warning" }));
    expect(screen.queryByTestId("queue-authority-banner")).toBeNull();

    // Restore then degrade again -> banner reappears.
    act(() => {
      mounted.ui.sessionStream.apply({
        session: "one",
        laneKey,
        op: "queue_authority",
        available: true,
        seq: 2,
      });
    });
    act(() => {
      mounted.ui.sessionStream.apply({
        session: "one",
        laneKey,
        op: "queue_authority",
        available: false,
        phase: "events",
        error: "event page poll failed",
      });
    });
    expect(screen.getByTestId("queue-authority-banner")).toBeTruthy();
  });

  it("keeps load-error and model-retry both visible with their own actions when both report identical diagnostic text", async () => {
    const mounted = await mountConversation({ historyError: "gateway timeout" });
    const retrySnapshot = {
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: {
        clientMessageId: "client-timeout-1",
        text: "run check",
        selection: {
          catalogRevision: "catalog-1",
          modelId: "sonnet",
          options: { effort: "high" },
          expectedSessionId: authority.sessionId,
          expectedRuntimeId: `runtime:${authority.sessionId}`,
          expectedAdapterGeneration: "adapter-1",
        },
        error: { code: -32001, message: "gateway timeout" },
      },
    };
    const spy = vi.spyOn(mounted.ui, "sessionModelSnapshot").mockReturnValue(retrySnapshot);
    const Conversation = makeConversation(mounted.ui);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});

    // Both independent failure banners must render simultaneously with their distinct actions.
    expect(screen.getByRole("button", { name: "Retry history" })).toBeTruthy();
    const retryBanner = screen.getByTestId("session-model-retry");
    expect(within(retryBanner).getByRole("button", { name: "Retry exact prompt" })).toBeTruthy();

    // Dismissing the history load error leaves the model-retry banner and its action intact.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("button", { name: "Retry history" })).toBeNull();
    expect(screen.getByTestId("session-model-retry")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry exact prompt" })).toBeTruthy();
    spy.mockRestore();
  });

  it("shows a later independent queue-authority warning even after dismissing a load-error with the same text", async () => {
    const mounted = await mountConversation({ historyError: "gateway timeout" });
    expect(screen.getByRole("button", { name: "Retry history" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("button", { name: "Retry history" })).toBeNull();

    const laneKey = mounted.ui.sessionLaneKey("one", authority);
    act(() => {
      mounted.ui.sessionStream.apply({
        session: "one",
        laneKey,
        op: "queue_authority",
        available: false,
        phase: "events",
        error: "gateway timeout",
      });
    });

    const queueBanner = screen.getByTestId("queue-authority-banner");
    expect(queueBanner.textContent).toContain("gateway timeout");
  });

  it("does not apply the main-pane floating-header standalone inset to the right-rail mismatch fallback", async () => {
    const mounted = await mountConversation();
    const SideChat = makeConversation(mounted.ui);
    render(
      <InRail>
      <SideChat
        params={{
          mode: "session",
          target: "one",
          ...authority,
          gatewayUrl: "http://other-gateway",
        }}
        chatBinding={{
          resolverId: "lens.nexus.conversation",
          target: {
            kind: "nexus-agent",
            gatewayUrl: "http://gateway",
            agentId: authority.agentId,
            sessionId: authority.sessionId,
          },
        }}
        active
        updateParams={() => {}}
      />
      </InRail>,
    );
    const fallback = screen.getByTestId("nexus-side-chat-unavailable");
    expect(fallback.getAttribute("data-standalone")).toBeNull();
  });

  it("applies the standalone header inset to the mismatch fallback when rendered in main under the floating app header", async () => {
    const mounted = await mountConversation();
    const MainConversation = makeConversation(mounted.ui);
    render(
      <MainConversation
        params={{ mode: "thread", target: "Nexus" }}
        chatBinding={{
          resolverId: "lens.nexus.conversation",
          target: {
            mode: "session",
            gatewayUrl: "http://gateway",
            agentId: authority.agentId,
            sessionId: authority.sessionId,
          },
        }}
        active
        updateParams={() => {}}
      />,
    );
    const fallback = screen.getByTestId("nexus-side-chat-unavailable");
    expect(fallback.getAttribute("data-standalone")).toBe("true");
    expect(fallback.textContent).toContain("Unavailable.");
  });
});

describe("NewChannelModal duplicate and transport error formatting", () => {
  it("formats duplicate-channel and raw Electron IPC 502 errors cleanly", () => {
    expect(
      formatNewChannelError(
        new Error(
          "Error invoking remote method 'nexus:create_thread': Error: 502 Bad Gateway: channel already exists",
        ),
        "test",
      ),
    ).toEqual({
      fieldError: "A channel named #test already exists",
      formError: null,
    });
    expect(
      formatNewChannelError(
        new Error("Error invoking remote method 'nexus:create_thread': Error: 502 Bad Gateway"),
        "test",
      ),
    ).toEqual({
      fieldError: null,
      formError: "Could not complete request. Please try again.",
    });
  });

  it("renders duplicate-channel conflict inline next to the channel name field and clears on edit", async () => {
    const onCreate = vi.fn().mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'nexus:create_thread': Error: 409 Conflict: channel already exists",
      ),
    );
    render(
      <NewChannelModal
        open
        onClose={() => {}}
        members={[]}
        onCreate={onCreate}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "New channel" });
    const nameInput = within(dialog).getByLabelText("Channel name");
    fireEvent.change(nameInput, { target: { value: "test" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    const fieldAlert = await within(dialog).findByText("A channel named #test already exists");
    expect(fieldAlert.getAttribute("role")).toBe("alert");
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
    expect(nameInput.getAttribute("aria-describedby")).toBe(fieldAlert.id);
    expect(dialog.textContent).not.toContain("Error invoking remote method");
    expect(dialog.textContent).not.toContain("409");

    // Editing the channel name clears the inline conflict error immediately.
    fireEvent.change(nameInput, { target: { value: "test-2" } });
    expect(within(dialog).queryByText("A channel named #test already exists")).toBeNull();
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("preserves generic 409/duplicate conflicts as form errors without mislabeling the channel name field", async () => {
    expect(
      formatNewChannelError(
        new Error("409 Conflict: the selected membership changed; try again"),
        "ops",
      ),
    ).toEqual({
      fieldError: null,
      formError: "the selected membership changed; try again",
    });
    expect(
      formatNewChannelError(new Error("Duplicate member selection"), "ops"),
    ).toEqual({
      fieldError: null,
      formError: "Duplicate member selection",
    });
    expect(
      formatNewChannelError(
        Object.assign(new Error("conflict"), { reason: "name_taken" }),
        "ops",
      ),
    ).toEqual({
      fieldError: "A channel named #ops already exists",
      formError: null,
    });

    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(new Error("409 Conflict: the selected membership changed; try again"));
    render(<NewChannelModal open onClose={() => {}} members={[]} onCreate={onCreate} />);
    const dialog = screen.getByRole("dialog", { name: "New channel" });
    const nameInput = within(dialog).getByLabelText("Channel name");
    fireEvent.change(nameInput, { target: { value: "ops" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    expect(
      await within(dialog).findByText("the selected membership changed; try again"),
    ).toBeTruthy();
    expect(within(dialog).queryByText(/already exists/i)).toBeNull();
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
  });

  it("does not apply a late duplicate-name rejection to a newer edited channel name draft", async () => {
    let rejectFirst!: (err: unknown) => void;
    const onCreate = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        }),
    );
    render(<NewChannelModal open onClose={() => {}} members={[]} onCreate={onCreate} />);
    const dialog = screen.getByRole("dialog", { name: "New channel" });
    const nameInput = within(dialog).getByLabelText("Channel name");

    fireEvent.change(nameInput, { target: { value: "taken" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));

    // Edit draft to a new name while the first request is still pending.
    fireEvent.change(nameInput, { target: { value: "new-room" } });

    await act(async () => {
      rejectFirst(Object.assign(new Error("channel already exists"), { reason: "name_taken" }));
      await Promise.resolve();
    });

    expect(within(dialog).queryByText(/already exists/i)).toBeNull();
    expect(nameInput.getAttribute("aria-invalid")).toBeNull();
    expect(nameInput.getAttribute("aria-describedby")).toBeNull();
  });

  it("handles Electron-wrapped 409 name_taken (active with thread_id and archived without thread_id) and generic conflict cleanly", async () => {
    const activeJson = JSON.stringify({
      error: {
        code: "name_taken",
        message: "A channel named #test already exists",
        name: "test",
        thread_id: "th_secret_123",
      },
    });
    const archivedJson = JSON.stringify({
      error: {
        code: "name_taken",
        message: "A channel named #test already exists",
        name: "test",
      },
    });
    const conflictJson = JSON.stringify({
      error: {
        code: "conflict",
        message: "expectedThreadId mismatch",
      },
    });

    expect(
      formatNewChannelError(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads: ${activeJson}`,
        ),
        "test",
      ),
    ).toEqual({
      fieldError: "A channel named #test already exists",
      formError: null,
    });
    expect(
      formatNewChannelError(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads: ${archivedJson}`,
        ),
        "test",
      ),
    ).toEqual({
      fieldError: "A channel named #test already exists",
      formError: null,
    });
    expect(
      formatNewChannelError(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads: ${conflictJson}`,
        ),
        "test",
      ),
    ).toEqual({
      fieldError: null,
      formError: "expectedThreadId mismatch",
    });
    expect(
      formatNewChannelError(
        {
          error: {
            code: "conflict",
            message: "Channel #test is locked by another update",
          },
        },
        "test",
      ),
    ).toEqual({
      fieldError: null,
      formError: "Channel #test is locked by another update",
    });

    const onCreate = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          `Error invoking remote method 'plugin:invoke': Error: nexus gateway 409 on /api/v1/threads: ${activeJson}`,
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          "Error invoking remote method 'plugin:invoke': Error: A channel named #archived-room already exists",
        ),
      );
    render(<NewChannelModal open onClose={() => {}} members={[]} onCreate={onCreate} />);
    const dialog = screen.getByRole("dialog", { name: "New channel" });
    const nameInput = within(dialog).getByLabelText("Channel name");

    fireEvent.change(nameInput, { target: { value: "test" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));
    expect(await within(dialog).findByText("A channel named #test already exists")).toBeTruthy();
    expect(dialog.textContent).not.toContain("Error invoking remote method");
    expect(dialog.textContent).not.toContain("th_secret_123");
    expect(dialog.textContent).not.toContain("409");

    fireEvent.change(nameInput, { target: { value: "archived-room" } });
    expect(within(dialog).queryByText("A channel named #test already exists")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Create channel" }));
    expect(
      await within(dialog).findByText("A channel named #archived-room already exists"),
    ).toBeTruthy();
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
  });
});

describe("host inset, available-space clamp, and A->B->A dismissal policy", () => {
  it("seats live right-rail side-chat banners at top 0px and clamps header maxHeight to available space", async () => {
    const mounted = await mountConversation({ warning: "Gateway recording gap" });
    const SideChat = makeConversation(mounted.ui);
    const sideView = render(
      <InRail>
        <SideChat
          params={{ mode: "session", target: "one", ...authority }}
          active
          updateParams={() => {}}
        />
      </InRail>,
    );
    await act(async () => {});
    const sideHeader = sideView.container.querySelector(".lens-chat-panel-header") as HTMLElement | null;
    expect(sideHeader).not.toBeNull();
    expect(sideHeader!.style.top).toBe("0px");
    expect(sideHeader!.style.maxHeight).toContain("calc(100% - ");
  });

  it("re-surfaces a dismissed warning A after changing to warning B and returning to A without an empty poll", async () => {
    const mounted = await mountConversation({ warning: "warning A" });
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("warning A");

    fireEvent.click(screen.getByRole("button", { name: "Dismiss recording warning" }));
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();

    mounted.setWarning("warning B");
    await mounted.pushTranscriptUpdate();
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("warning B");

    // Returning directly to warning A (without null poll) must surface the renewed warning A.
    mounted.setWarning("warning A");
    await mounted.pushTranscriptUpdate();
    expect(screen.getByTestId("recording-warning-banner").textContent).toContain("warning A");
  });

  it("drops the global app-header inset when a main conversation is seated in a split or expanded TileFrame and refreshes on move", async () => {
    const mounted = await mountConversation({ warning: "Gateway recording gap" });
    const MainChat = makeConversation(mounted.ui);
    const ids = createIdFactory();
    const baseState = createDefaultLayout(ids);
    const mainId = baseState.activeSurfaceId;
    const aloneState: WorkbenchLayoutState = {
      ...baseState,
      surfaces: {
        ...baseState.surfaces,
        [mainId]: { ...baseState.surfaces[mainId]!, headerInset: "under" },
      },
    };
    const splitState = splitSurface(
      aloneState,
      mainId,
      "row",
      { kind: "chat", sessionId: "peer-split", title: "Peer", headerInset: "under" },
      ids,
    ).state;

    const noop = () => {};
    const makePort = (state: WorkbenchLayoutState): LayoutPort =>
      ({
        state,
        focusSurface: noop,
        restoreLayout: noop,
        openSurface: () => "",
        updateSurfaceParams: noop,
        convertSurface: () => "",
        replaceRegionSurface: () => "",
        splitSurface: () => "",
        closeSurface: noop,
        moveSurface: noop,
        resizeSplit: noop,
        maximizeSurface: noop,
        restoreMaximized: noop,
        floatSurface: noop,
        dockSurface: noop,
        updateFloatingBounds: noop,
        focusFloatingSurface: noop,
        toggleRegion: noop,
        setRegionSize: noop,
        setRegionTab: noop,
        openTakeover: noop,
        closeTakeover: noop,
        closeRegion: noop,
      }) as unknown as LayoutPort;

    const renderContext = {
      frame: "tile" as const,
      header: DEFAULT_HEADER_CHROME,
      regionId: "main" as const,
      safeAreaClassName: "",
    };

    const renderTiled = (state: WorkbenchLayoutState) => (
      <TiledRegion
        renderContext={renderContext}
        node={state.regions.main.tree!}
        port={makePort(state)}
        activeSurfaceId={mainId}
        renderSurface={(s) =>
          s.id === mainId ? (
            <MainChat
              params={{ mode: "session", target: "one", ...authority }}
              active
              updateParams={noop}
            />
          ) : (
            <div data-testid="split-peer">Peer</div>
          )
        }
      />
    );

    // 1) Alone in main. T-910 (main-v3; was: the header seat, under the app header, 48px):
    //    a lone pane draws its own tab strip and row like a split pane, so ChatPanel
    //    counts no app-header offset here either.
    const view = render(renderTiled(aloneState));
    await act(async () => {});
    const mainTile = () =>
      view.container.querySelector(`[data-surface-id="${mainId}"]`) as HTMLElement;
    const header = () =>
      mainTile().querySelector(".lens-chat-panel-header") as HTMLElement;
    expect(mainTile().classList.contains("lens-header-offset")).toBe(false);
    expect(header().style.top).toBe("0px");
    expect(header().style.maxHeight).toBe("max(0px, calc(100% - 0px))");

    // 2) Tiled in a real main split (TiledRegion -> TileFrame draws its own row
    //    at the top of the plate: v23 gate 1 fix 3, no lens-header-offset band):
    //    ChatPanel MUST NOT count the 48px app header offset.
    view.rerender(renderTiled(splitState));
    await act(async () => {});
    expect(mainTile().classList.contains("lens-header-offset")).toBe(false);
    expect(header().style.top).toBe("0px");
    expect(header().style.maxHeight).toBe("max(0px, calc(100% - 0px))");

    // 3) Expanded (maximize layer draws its own offset frame row): stays 0px (no double-count).
    view.rerender(
      <TileFrame
        surface={aloneState.surfaces[mainId]!}
        active
        regionId="main"
        placement="main"
        port={makePort(aloneState)}
        seat="tile"
        expanded
        onFocus={noop}
      >
        <MainChat
          params={{ mode: "session", target: "one", ...authority }}
          active
          updateParams={noop}
        />
      </TileFrame>,
    );
    await act(async () => {});
    expect(mainTile().classList.contains("lens-header-offset")).toBe(true);
    expect(header().style.top).toBe("0px");
    expect(header().style.maxHeight).toBe("max(0px, calc(100% - 0px))");

    // 4) Moved back to alone in main: refreshes on the move. T-910 (was: restores the
    //    48px under-header inset): alone, the pane draws its own strip and row, so 0px.
    view.rerender(renderTiled(aloneState));
    await act(async () => {});
    expect(mainTile().classList.contains("lens-header-offset")).toBe(false);
    expect(header().style.top).toBe("0px");
    expect(header().style.maxHeight).toBe("max(0px, calc(100% - 0px))");
  });
});

describe("complete dismiss, deduplication, and non-clipping contracts", () => {
  it("extracts underlying error detail from prefixed recording warnings and deduplicates with matching load errors", async () => {
    expect(
      recordingWarningErrorDetail(formatRecordingWarningBanner("Recording paused: disk full")),
    ).toBe("disk full");
    expect(
      recordingWarningErrorDetail(
        formatRecordingWarningBanner("Recording paused — saved history remains available. disk full"),
      ),
    ).toBe("disk full");
    expect(
      recordingWarningErrorDetail(
        formatRecordingWarningBanner("Recording paused — saved history remains available."),
      ),
    ).toBe("Recording paused — saved history remains available.");

    const mounted = await mountConversation({ warning: "Recording paused: disk full" });
    expect(screen.getByTestId("recording-warning-banner")).toBeTruthy();

    mounted.setHistoryError("disk full");
    await mounted.pushTranscriptUpdate();

    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("disk full");
    expect(alert.querySelector(".nx-banner-body")).not.toBeNull();
    expect(alert.querySelector(".nx-banner-actions")).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByTestId("recording-warning-banner")).toBeNull();
  });

  it("dismisses model-retry banners and reappears when a new clientMessageId fails with identical error text", async () => {
    const mounted = await mountConversation();
    const makeRetrySnapshot = (clientMessageId: string) => ({
      catalog: null,
      desired: null,
      reportedActive: null,
      retryDraft: {
        clientMessageId,
        text: "run check",
        selection: {
          catalogRevision: "catalog-1",
          modelId: "sonnet",
          options: { effort: "high" },
          expectedSessionId: authority.sessionId,
          expectedRuntimeId: `runtime:${authority.sessionId}`,
          expectedAdapterGeneration: "adapter-1",
        },
        error: { code: -32001, message: "gateway timeout" },
      },
    });
    let currentRetrySnapshot = makeRetrySnapshot("client-msg-1");
    const spy = vi
      .spyOn(mounted.ui, "sessionModelSnapshot")
      .mockImplementation(() => currentRetrySnapshot);

    const Conversation = makeConversation(mounted.ui);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});

    const banner = screen.getByTestId("session-model-retry");
    expect(banner.querySelector(".nx-banner-body")).not.toBeNull();
    expect(banner.querySelector(".nx-banner-actions")).not.toBeNull();
    const dismissBtn = within(banner).getByRole("button", {
      name: "Dismiss model retry error",
    });
    expect(dismissBtn.getAttribute("type")).toBe("button");
    fireEvent.click(dismissBtn);
    expect(screen.queryByTestId("session-model-retry")).toBeNull();

    // Rerender with the exact same failed clientMessageId: remains dismissed.
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});
    expect(screen.queryByTestId("session-model-retry")).toBeNull();

    // A new prompt attempt (new clientMessageId) failing with the same error re-surfaces.
    currentRetrySnapshot = makeRetrySnapshot("client-msg-2");
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});
    expect(screen.getByTestId("session-model-retry")).toBeTruthy();
    spy.mockRestore();
  });

  it.each([true, false])("keeps stopped status and Resume after dismiss (operator stopped: %s)", async (operatorStopped) => {
    const mounted = await mountConversation({
      lifecycle: { id: `ri_${"c".repeat(64)}`, startedAt: 200 },
    });
    const targetKey = agentLifecycleTargetKey(
      "http://gateway",
      authority.agentId,
      authority.sessionId,
    );
    let currentOps: ReadonlyMap<string, AgentLifecycleOperation> = new Map([
      [
        targetKey,
        {
          gatewayUrl: "http://gateway",
          agentId: authority.agentId,
          sessionId: authority.sessionId,
          action: "resume",
          idempotencyKey: "idem-1",
          commandId: "cmd-1",
          receiptStatus: "error",
          phase: "failed",
          reason: null,
          revision: 1,
          submitting: false,
          error: "daemon unavailable",
          updatedAt: 100,
        },
      ],
    ]);
    const opSpy = vi
      .spyOn(mounted.ui, "getAgentLifecycleSnapshot")
      .mockImplementation(() => currentOps);
    const resumeSpy = vi
      .spyOn(mounted.ui, "runAgentLifecycleAction")
      .mockResolvedValue(null);
    const storeSnapshot = mounted.ui.store.getSnapshot();
    const stoppedStoreSnapshot = {
      ...storeSnapshot,
      runtimes: [
        {
          agentId: authority.agentId,
          runtimeId: authority.sessionId,
          active: false,
          presence: "offline" as const,
          harness: "claude" as const,
          stoppedAt: 150,
          ...(operatorStopped ? { supervisionReport: { state: "disabled", reason: "operator_stop" } } : {}),
        },
      ],
    };
    const storeSpy = vi
      .spyOn(mounted.ui.store, "getSnapshot")
      .mockReturnValue(stoppedStoreSnapshot);

    const Conversation = makeConversation(mounted.ui);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});

    const banner = screen.getByTestId("nexus-session-lifecycle-banner");
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toContain("Resume failed: daemon unavailable");
    expect(banner.querySelector(".nx-banner-body")).not.toBeNull();
    expect(banner.querySelector(".nx-banner-actions")).not.toBeNull();
    const dismissBtn = within(banner).getByRole("button", {
      name: "Dismiss lifecycle error",
    });
    expect(dismissBtn.getAttribute("type")).toBe("button");
    const resumeBtnBefore = within(banner).getByRole("button", { name: "Resume" });
    expect(resumeBtnBefore).toBeTruthy();
    dismissBtn.focus();
    fireEvent.click(dismissBtn);

    expect(screen.queryByText(/daemon unavailable/i)).toBeNull();
    expect(screen.queryByText(/Resume failed/i)).toBeNull();
    const fallbackBanner = screen.getByTestId("nexus-session-lifecycle-banner");
    expect(fallbackBanner.getAttribute("role")).toBe("status");
    expect(fallbackBanner.getAttribute("data-tone")).toBe("done");
    if (operatorStopped) {
      expect(fallbackBanner.textContent).toContain("Stopped by operator");
    } else {
      expect(fallbackBanner.textContent).not.toContain("Stopped by operator");
      expect(fallbackBanner.textContent).toContain("Session stopped");
    }
    expect(
      within(fallbackBanner).queryByRole("button", { name: "Dismiss lifecycle error" }),
    ).toBeNull();
    const resumeBtnAfter = within(fallbackBanner).getByRole("button", { name: "Resume" });
    expect(resumeBtnAfter).toBeTruthy();
    expect(document.activeElement).toBe(resumeBtnAfter);

    // Clicking Resume after dismissing the prior error still triggers a fresh Resume action.
    fireEvent.click(resumeBtnAfter);
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    expect(resumeSpy).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: authority.agentId, sessionId: authority.sessionId }),
      "resume",
    );

    // New failed Resume lifecycle operation re-surfaces the error banner cleanly.
    currentOps = new Map([
      [
        targetKey,
        {
          gatewayUrl: "http://gateway",
          agentId: authority.agentId,
          sessionId: authority.sessionId,
          action: "resume",
          idempotencyKey: "idem-2",
          commandId: "cmd-2",
          receiptStatus: "error",
          phase: "failed",
          reason: null,
          revision: 1,
          submitting: false,
          error: "daemon unavailable",
          updatedAt: 200,
        },
      ],
    ]);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});
    const resurfaced = screen.getByTestId("nexus-session-lifecycle-banner");
    expect(resurfaced.getAttribute("role")).toBe("alert");
    expect(resurfaced.textContent).toContain("Resume failed: daemon unavailable");
    expect(within(resurfaced).getByRole("button", { name: "Resume" })).toBeTruthy();
    expect(
      within(resurfaced).getByRole("button", { name: "Dismiss lifecycle error" }),
    ).toBeTruthy();

    opSpy.mockRestore();
    resumeSpy.mockRestore();
    storeSpy.mockRestore();
  });

  it("fully dismisses non-operator-stopped lifecycle error banners and reappears on a new attempt", async () => {
    const mounted = await mountConversation({
      lifecycle: { id: `ri_${"d".repeat(64)}`, startedAt: 200 },
    });
    const targetKey = agentLifecycleTargetKey(
      "http://gateway",
      authority.agentId,
      authority.sessionId,
    );
    let currentOps: ReadonlyMap<string, AgentLifecycleOperation> = new Map([
      [
        targetKey,
        {
          gatewayUrl: "http://gateway",
          agentId: authority.agentId,
          sessionId: authority.sessionId,
          action: "restart",
          idempotencyKey: "idem-restart-1",
          commandId: "cmd-r-1",
          receiptStatus: "error",
          phase: "failed",
          reason: null,
          revision: 1,
          submitting: false,
          error: "restart rejected",
          updatedAt: 100,
        },
      ],
    ]);
    const opSpy = vi
      .spyOn(mounted.ui, "getAgentLifecycleSnapshot")
      .mockImplementation(() => currentOps);
    const storeSnapshot = mounted.ui.store.getSnapshot();
    const liveStoreSnapshot = {
      ...storeSnapshot,
      runtimes: [
        {
          agentId: authority.agentId,
          runtimeId: authority.sessionId,
          active: true,
          presence: "online" as const,
          harness: "claude" as const,
        },
      ],
    };
    const storeSpy = vi
      .spyOn(mounted.ui.store, "getSnapshot")
      .mockReturnValue(liveStoreSnapshot);

    const Conversation = makeConversation(mounted.ui);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});

    const banner = screen.getByTestId("nexus-session-lifecycle-banner");
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.textContent).toContain("Restart failed: restart rejected");
    fireEvent.click(
      within(banner).getByRole("button", { name: "Dismiss lifecycle error" }),
    );
    expect(screen.queryByTestId("nexus-session-lifecycle-banner")).toBeNull();

    currentOps = new Map([
      [
        targetKey,
        {
          gatewayUrl: "http://gateway",
          agentId: authority.agentId,
          sessionId: authority.sessionId,
          action: "restart",
          idempotencyKey: "idem-restart-2",
          commandId: "cmd-r-2",
          receiptStatus: "error",
          phase: "failed",
          reason: null,
          revision: 1,
          submitting: false,
          error: "restart rejected",
          updatedAt: 200,
        },
      ],
    ]);
    mounted.view.rerender(
      <Conversation
        params={{ mode: "session", target: "one", ...authority }}
        active
        updateParams={() => {}}
      />,
    );
    await act(async () => {});
    expect(screen.getByTestId("nexus-session-lifecycle-banner").textContent).toContain(
      "Restart failed: restart rejected",
    );

    opSpy.mockRestore();
    storeSpy.mockRestore();
  });

  it("isolates dismissed load errors by conversation mode across identically named thread and dm targets", async () => {
    const mounted = await mountConversation();
    mounted.view.unmount();
    vi.mocked(mounted.invoke).mockImplementation(async (verb: string) => {
      if (verb === "status") {
        return {
          configured: true,
          connected: true,
          writeAuthenticated: true,
          gatewayUrl: "http://gateway",
          recordingMode: "gateway",
        };
      }
      if (verb === "members") {
        return { members: [{ name: "ops", ...authority, agent: "claude", presence: "online" }] };
      }
      if (verb === "threads") return { threads: [{ name: "ops", members: [] }] };
      if (verb === "thread_history") throw new Error("channel timeout");
      if (verb === "dm_history") throw new Error("channel timeout");
      return {};
    });
    await act(async () => {
      await mounted.ui.store.refresh();
    });

    const Conversation = makeConversation(mounted.ui);
    const view = render(
      <Conversation
        params={{ mode: "thread", target: "ops" }}
        active
        updateParams={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Dismiss error" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
    expect(screen.queryByRole("alert")).toBeNull();

    // Switching to DM "ops" must not inherit the dismissed thread banner state.
    view.rerender(
      <Conversation
        params={{ mode: "dm", target: "ops" }}
        active
        updateParams={() => {}}
      />,
    );
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Could not load ops"));
  });

  it("enforces non-clipping wrap and flex-shrink CSS rules on banners, text bodies, and action buttons", () => {
    const css = readFileSync(resolve(process.cwd(), "plugins/lens.nexus/ui/nexus.css"), "utf8");
    const rule = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = css.match(new RegExp(`${escaped}\\s*\\{(?<body>[^}]*)\\}`));
      return match?.groups?.body ?? "";
    };

    for (const selector of [".nx-banner", ".nx-conversation-error"]) {
      const body = rule(selector);
      expect(body).toMatch(/flex-shrink:\s*0/);
      expect(body).toMatch(/flex-wrap:\s*wrap/);
      expect(body).toMatch(/min-width:\s*0/);
    }

    const bannerBody = rule(".nx-banner-body");
    expect(bannerBody).toMatch(/min-width:\s*0/);
    expect(bannerBody).toMatch(/white-space:\s*normal/);
    expect(bannerBody).toMatch(/overflow-wrap:\s*anywhere/);

    const bannerBodyChild = rule(".nx-banner-body > *");
    expect(bannerBodyChild).toMatch(/min-width:\s*0/);
    expect(bannerBodyChild).toMatch(/white-space:\s*normal/);
    expect(bannerBodyChild).toMatch(/overflow-wrap:\s*anywhere/);

    const actions = rule(".nx-banner-actions");
    expect(actions).toMatch(/flex-shrink:\s*0/);
    expect(actions).toMatch(/flex-wrap:\s*wrap/);

    const actionButton = rule(".nx-banner-actions button");
    expect(actionButton).toMatch(/flex-shrink:\s*0/);
    expect(actionButton).toMatch(/var\(--lens-/);
    expect(actionButton).not.toMatch(/#[0-9a-fA-F]{3,8}|rgba?\(/);
  });
});
