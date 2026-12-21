// @vitest-environment jsdom
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusSnapshot } from "../store";
import type { NexusUi } from "../runtime";
import { NexusDirectory } from "./NexusDirectory";

afterEach(cleanup);

const now = Date.now();
const snapshot = {
  status: { configured: true, connected: true, writeAuthenticated: true, gatewayUrl: "http://127.0.0.1:4551" },
  threads: [],
  members: [{ agentId: "a_designer", name: "Designer", sessionId: "s_designer", agent: "codex", role: null, presence: "busy", currentWork: null }],
  runtimes: [{
    agentId: "a_designer", runtimeId: "s_designer", active: true, presence: "busy", harness: "codex", transport: "pty",
    subagents: [{ id: "sub-1", who: "runner", task: "Check mobile layouts", startedAt: now - 5_000, live: true }],
  }],
  avatars: new Map(), conversationRevisions: {}, errors: {}, loading: false,
} as unknown as NexusSnapshot;

const uiWith = (invoke: (cmd: string, args?: unknown) => unknown) =>
  ({
    store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: vi.fn() },
    ctx: { backend: { invoke: vi.fn(async (cmd: string, args?: unknown) => invoke(cmd, args)) }, nav: { openSurface: vi.fn() } },
    openAgentSession: vi.fn(),
    openAgentBrief: vi.fn(),
  }) as unknown as NexusUi;

describe("Agent activity finished tasks", () => {
  it("shows the parent session's finished tasks as Done rows under the running ones", async () => {
    const ui = uiWith((cmd) =>
      cmd === "session_subagents"
        ? {
            available: true,
            sessionId: "s_designer",
            subagents: [{
              id: "t1", parentSessionId: "s_designer", parentAgentId: "a_designer", label: "Review the strip",
              status: "done", finishedAt: new Date(now - 8 * 60_000).toISOString(), summary: "Checked the strip",
            }],
          }
        : {},
    );
    render(<NexusDirectory ui={ui} snapshot={snapshot} params={{ view: "activity" }} />);
    const row = await screen.findByTestId("nexus-activity-finished");
    expect(ui.ctx.backend.invoke).toHaveBeenCalledWith("session_subagents", { sessionId: "s_designer", limit: 20 });
    expect(within(row).getByText("Review the strip")).toBeTruthy();
    expect(within(row).getByText("Checked the strip · Finished 8 min ago")).toBeTruthy();
    expect(within(row).getByText("Done")).toBeTruthy();
    expect(within(screen.getByTestId("nexus-activity-tasks")).getByText("Running")).toBeTruthy();
    expect(screen.queryByTestId("nexus-activity-finished-unavailable")).toBeNull();
  });

  it("keeps the not-available row when the Gateway has no finished-task route", async () => {
    const ui = uiWith(() => ({ available: false }));
    render(<NexusDirectory ui={ui} snapshot={snapshot} params={{ view: "activity" }} />);
    await waitFor(() => expect(ui.ctx.backend.invoke).toHaveBeenCalled());
    expect(screen.getByTestId("nexus-activity-finished-unavailable")).toBeTruthy();
    expect(screen.queryByTestId("nexus-activity-finished")).toBeNull();
  });
});
