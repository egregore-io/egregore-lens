// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { JobsPageDeco } from "./JobsPageDeco";
import type { LoopCandidate, LoopEntry, LoopRow, LoopsBackend, LoopsList } from "./loopsApi";
import type { NexusUi } from "./runtime";

const NOW_MS = Date.parse("2026-12-26T13:30:00Z");

type RichLoopRow = LoopRow & {
  condition?: string | null;
  pushed_24h?: number | null;
  looks_24h?: number | null;
  source_label?: string | null;
  description?: string | null;
};

function makeLoop(overrides: Partial<RichLoopRow> = {}): RichLoopRow {
  return {
    id: "loop-1",
    name: "Inbox monitor",
    kind: "watcher",
    target: "agent:assistant",
    delivery: "wake",
    schedule: null,
    command: "python3 watch.py",
    project: "workspace-a",
    scheduler: "systemd",
    made_by: "operator",
    origin: "managed",
    unit: "inbox.service",
    enabled: true,
    last_run: "2026-12-26T13:20:00Z",
    next_run: null,
    result: "ok",
    attention: null,
    changed_at: "2026-12-26T13:00:00Z",
    can_manage: true,
    source_label: "Gmail",
    condition: "a message needs a reply",
    pushed_24h: 3,
    looks_24h: 0,
    description: "Watches incoming mail and alerts the assistant.",
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<LoopCandidate> = {}): LoopCandidate {
  return {
    id: "cand-1",
    name: "nightly-backup.timer",
    kind: "script",
    target: null,
    schedule: "Daily at 3:00 AM",
    unit: "nightly-backup.timer",
    enabled: true,
    last_run: "2026-12-26T03:00:00Z",
    next_run: "2026-12-27T03:00:00Z",
    result: "ok",
    attention: null,
    owner_kind: "system",
    owner_id: null,
    origin: "systemd",
    ...overrides,
  };
}

function createFakeBackend(options: {
  list?: LoopsList | (() => Promise<LoopsList>);
  history?: LoopEntry[];
  onInvoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> | unknown;
}) {
  const invoke = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    if (options.onInvoke) {
      const handled = await options.onInvoke(command, args);
      if (handled !== undefined) return handled;
    }
    if (command === "loops_list") {
      if (typeof options.list === "function") return options.list();
      return (
        options.list ?? {
          companion_ready: true,
          scheduler: "systemd",
          loops: [],
          candidates: [],
        }
      );
    }
    if (command === "loops_history") {
      return { entries: options.history ?? [] };
    }
    if (command === "loops_adopt") {
      return { id: "adopted-1" };
    }
    return { ok: true };
  });
  return { invoke } as LoopsBackend & { invoke: ReturnType<typeof vi.fn> };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("JobsPageDeco", () => {
  it("distinguishes loading skeletons, failed read with retry, and empty state", async () => {
    let resolveList!: (value: LoopsList) => void;
    let rejectFirst = true;
    const backend = createFakeBackend({
      list: () =>
        new Promise<LoopsList>((resolve, reject) => {
          if (rejectFirst) {
            rejectFirst = false;
            resolveList = resolve;
            setTimeout(() => reject(new Error("Daemon unreachable")), 10);
          } else {
            resolve({
              companion_ready: true,
              scheduler: "systemd",
              loops: [],
              candidates: [],
            });
          }
        }),
    });

    render(<JobsPageDeco backend={backend} nowMs={NOW_MS} />);

    // Loading state shows skeletons, never premature empty text
    expect(screen.getByTestId("jobs-list-skeleton")).toBeTruthy();
    expect(screen.getByTestId("jobs-detail-skeleton")).toBeTruthy();
    expect(screen.queryByText(/No jobs here yet/i)).toBeNull();
    expect(screen.getByText("Loading jobs…")).toBeTruthy();

    // Failed state offers Try again
    await screen.findByTestId("jobs-list-error");
    expect(screen.getByText("Could not read jobs")).toBeTruthy();
    expect(screen.getAllByText("Could not refresh jobs from this machine.")).toHaveLength(1);
    expect(screen.queryByLabelText("Job details unavailable")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    // Empty state appears only once ready with zero rows
    await screen.findByTestId("jobs-list-empty");
    expect(screen.getByText("No jobs here yet.")).toBeTruthy();
    expect(resolveList).toBeDefined();
  });

  it("switches across All, Conditional, Scheduled, Subscribed, and picture/list modes", async () => {
    const loops = [
      makeLoop({ id: "sub-1", name: "Mail watcher", kind: "watcher", schedule: null }),
      makeLoop({
        id: "sched-1",
        name: "Queue check",
        kind: "script",
        schedule: "Every 15 minutes",
        next_run: "2026-12-26T13:45:00Z",
        condition: "a build waited too long",
        looks_24h: 96,
        pushed_24h: 1,
        attention: "One run failed",
      }),
      makeLoop({
        id: "rem-1",
        name: "Daily review",
        kind: "reminder",
        schedule: "Daily at 9:00 AM",
        next_run: "2026-12-27T09:00:00Z",
        condition: null,
        pushed_24h: 1,
        looks_24h: 1,
        project: "workspace-b",
      }),
    ];
    const backend = createFakeBackend({
      list: {
        companion_ready: true,
        scheduler: "systemd",
        loops,
        candidates: [makeCandidate()],
      },
      history: [{ at: "2026-12-26T13:15:00Z", result: "ok", message: "Alert sent" }],
    });

    render(
      <JobsPageDeco
        backend={backend}
        targets={["agent:assistant"]}
        projectLabels={new Map([["workspace-a", "Alpha"], ["workspace-b", "Beta"]])}
        nowMs={NOW_MS}
      />,
    );

    await screen.findByTestId("jobs-list-view");
    expect(screen.getByText("Needs a look")).toBeTruthy();
    expect(screen.getByText("Mail watcher")).toBeTruthy();
    expect(screen.getByTestId("jobs-detail-card")).toBeTruthy();

    // Conditional picture view + toggle to List
    fireEvent.click(screen.getByTestId("jobs-cat-conditional"));
    expect(screen.getByTestId("jobs-conditional-view")).toBeTruthy();
    expect(screen.getByText("What it looks at")).toBeTruthy();
    fireEvent.click(screen.getByTestId("jobs-view-list"));
    expect(screen.getByTestId("jobs-list-view")).toBeTruthy();
    fireEvent.click(screen.getByTestId("jobs-view-picture"));
    expect(screen.getByTestId("jobs-conditional-view")).toBeTruthy();

    // Scheduled concentric clock view
    fireEvent.click(screen.getByTestId("jobs-cat-scheduled"));
    expect(screen.getByTestId("jobs-scheduled-view")).toBeTruthy();
    expect(screen.getByText("Again and again")).toBeTruthy();

    // Subscribed wires view
    fireEvent.click(screen.getByTestId("jobs-cat-subscribed"));
    expect(screen.getByTestId("jobs-subscribed-view")).toBeTruthy();
  });

  it("answers immediately on button press, locks double-press, and saves via sentence editor", async () => {
    let finishRun!: () => void;
    const savedDrafts: Array<Record<string, unknown>> = [];
    const backend = createFakeBackend({
      list: {
        companion_ready: true,
        scheduler: "systemd",
        loops: [
          makeLoop({
            id: "sched-1",
            name: "Health check",
            kind: "script",
            schedule: "Every 15 minutes",
            command: "scripts/check.py",
          }),
        ],
        candidates: [],
      },
      onInvoke: (command, args) => {
        if (command === "loops_run") {
          return new Promise<void>((resolve) => {
            finishRun = resolve;
          });
        }
        if (command === "loops_save") {
          savedDrafts.push(args ?? {});
          return { ok: true };
        }
        return undefined;
      },
    });

    render(
      <JobsPageDeco
        backend={backend}
        targets={["agent:assistant"]}
        nowMs={NOW_MS}
      />,
    );

    await screen.findByTestId("jobs-detail-card");
    const runBtn = screen.getByRole("button", { name: "Look now" });
    fireEvent.click(runBtn);

    // Immediate pending label and lock against double-press
    const busyBtn = await screen.findByRole("button", { name: "Looking…" });
    expect((busyBtn as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(busyBtn);
    expect(backend.invoke.mock.calls.filter(([cmd]) => cmd === "loops_run")).toHaveLength(1);

    finishRun();
    await screen.findByText("Run requested for Health check.");

    // Open New job sentence editor and create a reminder
    fireEvent.click(screen.getByTestId("jobs-new-btn"));
    expect(screen.getByTestId("jobs-sentence-editor")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Job name"), {
      target: { value: "Review queue" },
    });
    fireEvent.change(screen.getByLabelText("What"), {
      target: { value: "reminder" },
    });
    fireEvent.change(screen.getByLabelText("What it says"), {
      target: { value: "Check open reviews" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => expect(savedDrafts).toHaveLength(1));
    expect(savedDrafts[0]).toMatchObject({
      draft: expect.objectContaining({
        name: "Review queue",
        kind: "reminder",
        command: "Check open reviews",
      }),
    });
  });

  it("shows a found job from what it declares and really sent, and leaves out the rest", async () => {
    const backend = createFakeBackend({
      list: {
        companion_ready: false,
        scheduler: "in-process",
        loops: [],
        candidates: [
          makeCandidate({
            id: "found-mail",
            name: "mail-watch",
            kind: "watcher",
            schedule: null,
            target: "agent:assistant",
            description: "Reads new mail.",
            script: "mail-watch/watch.py",
            tells: "target",
            pushed_24h: 7,
            messages: [
              { at: "2026-12-26T13:20:00Z", text: "A reply needs an answer", arrived: true },
              { at: "2026-12-26T13:10:00Z", text: "A date was moved", arrived: false },
            ],
          }),
          makeCandidate({
            id: "found-relay",
            name: "status-relay",
            kind: "watcher",
            schedule: null,
            tells: "unknown",
            description: "Carries replies over.",
            script: "relay/run.py",
            listens: false,
            running: true,
            since: "2026-12-26T13:00:00Z",
          }),
        ],
      },
      history: [],
    });
    render(<JobsPageDeco backend={backend} nowMs={NOW_MS} />);

    await screen.findByText("2 on, 7 messages since yesterday");
    fireEvent.click(screen.getByTestId("jobs-cat-subscribed"));
    const card = screen.getByTestId("jobs-detail-card");
    expect(card.textContent).toContain("tells assistant");
    expect(card.textContent).toContain("It has had something to say 7 times since yesterday.");
    expect(card.textContent).toContain("Pushed to assistant");
    expect(card.textContent).toContain("A reply needs an answer");
    expect(card.textContent).toContain("did not arrive");
    expect(card.textContent).toContain("5 more since yesterday");
    expect(card.textContent).toContain("mail-watch/watch.py");
    // Nothing here would run it: no taking over, no new job, and one sentence why.
    expect(card.textContent).not.toContain("The old service is switched off");
    expect(screen.queryByRole("button", { name: "Adopt into Nexus" })).toBeNull();
    expect(screen.queryByRole("button", { name: "New job" })).toBeNull();
    expect(screen.queryByText("Only if")).toBeNull();
    expect(screen.queryByText("Subscribed to")).toBeNull();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
    expect(screen.getByText("Lens cannot run its own jobs yet")).toBeTruthy();
    expect(screen.getByText("7 messages")).toBeTruthy();

    expect(screen.queryByText("Status relay")).toBeNull();

    fireEvent.click(screen.getByTestId("jobs-cat-scripts"));
    const list = screen.getByTestId("jobs-list-view");
    expect(list.textContent).toContain("Status relay");
    expect(list.textContent).toContain("Carries replies over");
    expect(list.textContent).toMatch(/Running since \d+:\d\d/);
    expect(screen.queryByTestId("jobs-view-picture")).toBeNull();
    const script = screen.getByTestId("jobs-detail-card");
    expect(script.textContent).toMatch(/It has been running since \d+:\d\d\./);
    expect(script.textContent).toContain("relay/run.py");
    expect(script.textContent).not.toContain("Then");
    expect(script.textContent).not.toContain("Pushed");
  });

  it("rejects a saved Deco Revoke confirm callback with zero mutations when sourceGeneration switches from A to B", async () => {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const listeners = new Set<() => void>();
    let currentAgentId = "a_script_a";
    let snap = {
      status: {
        connected: true,
        gatewayUrl: "http://127.0.0.1:4100",
        localGatewayUrl: "http://127.0.0.1:4100",
        nodeId: "node-local",
        sourceGeneration: "gen-a",
      },
      sourceEpoch: 1,
      gatewayOffline: false,
    };
    const connect = vi.fn(async () => {
      const controller = new AbortController();
      return {
        nodeId: "node-local",
        generation: "grant-deco",
        daemonBootId: "boot-deco",
        capabilities: [],
        signal: controller.signal,
        current: () => !controller.signal.aborted,
        transport: {
          async write(bytes: Uint8Array) {
            const call = JSON.parse(decoder.decode(bytes)) as { method: string; params: Record<string, unknown> };
            const row = {
              agentId: currentAgentId,
              name: "pm-notice",
              owner: "Supervisor",
              state: "active",
              fingerprint: { path: "/usr/local/bin/pm-notice.py", sha256: "9c2e41d7aa55" },
              lastSeenAt: NOW_MS - 60_000,
              createdAt: NOW_MS - 86_400_000,
            };
            if (call.method === "local.system.list") {
              return encoder.encode(JSON.stringify([row]));
            }
            if (call.method === "local.system.show" && call.params.name === "pm-notice") {
              return encoder.encode(JSON.stringify({ ...row, activity: [] }));
            }
            throw new Error(`unexpected ${call.method}`);
          },
        },
      };
    });
    const backend = createFakeBackend({
      list: {
        companion_ready: true,
        scheduler: "systemd",
        loops: [],
        candidates: [],
      },
      history: [],
      onInvoke: (command) => {
        if (command === "system_identity_revoke" || command === "system_identity_restore") {
          return { name: "pm-notice", state: "revoked" };
        }
        return undefined;
      },
    });
    const ui = {
      store: {
        getSnapshot: () => snap,
        subscribe: (fn: () => void) => {
          listeners.add(fn);
          return () => void listeners.delete(fn);
        },
      },
      ctx: { backend, nexus: { connect } },
    } as unknown as NexusUi;

    render(<JobsPageDeco backend={backend} ui={ui} nowMs={NOW_MS} />);
    await screen.findByText("pm-notice");

    // Open the Revoke popover on source generation A and capture its Confirm button before rerender.
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    const confirmBtn = await screen.findByRole("button", { name: "Revoke pm-notice" });

    // Flip sourceGeneration to B (same script name, different agentId) before React rerenders,
    // then invoke the saved Confirm button callback from A.
    currentAgentId = "a_script_b";
    snap = {
      ...snap,
      status: {
        ...snap.status,
        sourceGeneration: "gen-b",
      },
    };
    fireEvent.click(confirmBtn);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Revoke pm-notice" })).toBeNull(),
    );
    expect(backend.invoke).not.toHaveBeenCalledWith("system_identity_revoke", expect.anything());
    expect(backend.invoke).not.toHaveBeenCalledWith("system_identity_restore", expect.anything());

    // Emit the source switch to reload B and ensure no stale popover remains open or mutates B.
    for (const fn of listeners) fn();
    await waitFor(() => expect(screen.getByText("pm-notice")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Revoke pm-notice" })).toBeNull();
    expect(backend.invoke).not.toHaveBeenCalledWith("system_identity_revoke", expect.anything());
  });
});
