// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setJobHistoryStoreForTest } from "./jobHistoryStore";
import { setJobsStoreForTest } from "./jobsStore";
import {
  notifyLoopsChanged,
  type LoopEntry,
  type LoopRow,
  type LoopsBackend,
  type LoopsList,
} from "./loopsApi";
import { setScriptIdentitiesStoreForTest } from "./scriptIdentitiesStore";
import type { NexusUi } from "./runtime";
import { useJobsPage, type JobsPageCommands, type JobsPageState } from "./useJobsPage";

function makeLoopRow(overrides: Partial<LoopRow> = {}): LoopRow {
  return {
    id: "loop-alpha",
    name: "Digest check",
    kind: "script",
    target: "agent:worker",
    delivery: "wake",
    schedule: "Every hour",
    command: "python digest.py",
    project: "workspace",
    scheduler: "systemd",
    made_by: "operator",
    origin: "managed",
    unit: "digest-check.timer",
    enabled: true,
    last_run: "2026-06-15T11:00:00Z",
    next_run: "2026-06-15T12:00:00Z",
    result: "success",
    attention: null,
    changed_at: null,
    can_manage: true,
    ...overrides,
  };
}

function makeBackend(handlers: {
  onList?: () => Promise<LoopsList>;
  onHistory?: (loopId: string) => Promise<{ entries: LoopEntry[] }>;
  onIdentities?: () => Promise<unknown[] | null>;
  onCommand?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}) {
  const counts = { list: 0, history: 0, identities: 0, mutations: [] as string[] };
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const backend: LoopsBackend = {
    async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
      if (command === "loops_list") {
        counts.list += 1;
        if (handlers.onList) return (await handlers.onList()) as T;
        return {
          companion_ready: true,
          scheduler: "systemd",
          loops: [makeLoopRow()],
          candidates: [],
        } as T;
      }
      if (command === "loops_history") {
        counts.history += 1;
        const loopId = String(args?.loopId ?? "");
        if (handlers.onHistory) return (await handlers.onHistory(loopId)) as T;
        return {
          entries: [{ at: "2026-06-15T11:00:00Z", result: "success", message: "Run success." }],
        } as T;
      }
      counts.mutations.push(command);
      if (handlers.onCommand) return (await handlers.onCommand(command, args)) as T;
      return {} as T;
    },
  };
  const connect = vi.fn(async () => {
    const controller = new AbortController();
    return {
      nodeId: "node-local",
      generation: "grant-jobs",
      daemonBootId: "boot-jobs",
      capabilities: [],
      signal: controller.signal,
      current: () => !controller.signal.aborted,
      transport: {
        async write(bytes: Uint8Array) {
          const call = JSON.parse(decoder.decode(bytes)) as { method: string };
          if (call.method === "local.system.list") {
            counts.identities += 1;
            const rows = handlers.onIdentities ? await handlers.onIdentities() : null;
            if (!rows) {
              throw Object.assign(new Error("refused"), { state: "refused" });
            }
            return encoder.encode(JSON.stringify(rows));
          }
          throw Object.assign(new Error("refused"), { state: "refused" });
        },
      },
    };
  });
  const ui = {
    store: {
      getSnapshot: () => ({
        status: {
          connected: true,
          gatewayUrl: "http://127.0.0.1:4100",
          localGatewayUrl: "http://127.0.0.1:4100",
          nodeId: "node-local",
        },
        sourceEpoch: 1,
        gatewayOffline: false,
      }),
      subscribe: () => () => undefined,
    },
    bridgeAgents: { nodeId: () => "node-local" },
    ctx: { backend, nexus: { connect } },
  } as unknown as NexusUi;
  return { backend, ui, counts };
}

function Harness({
  backend,
  ui,
  onUpdate,
}: {
  backend: LoopsBackend;
  ui?: NexusUi;
  onUpdate: (snap: { state: JobsPageState; commands: JobsPageCommands }) => void;
}) {
  const result = useJobsPage({ backend, ui, nowMs: Date.parse("2026-06-15T11:45:00Z") });
  onUpdate(result);
  return (
    <div data-status={result.state.status} data-count={result.state.model.allItems.length}>
      {result.state.model.selectedJob?.name ?? "none"}
    </div>
  );
}

describe("useJobsPage and per-kind jobs stores", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shares ONE read across two mounted viewers and keeps data separate from commands", async () => {
    const { backend, ui, counts } = makeBackend({});
    let latestState: JobsPageState | null = null;
    let latestCommands: JobsPageCommands | null = null;

    const view = render(
      <>
        <Harness
          backend={backend}
          ui={ui}
          onUpdate={({ state, commands }) => {
            latestState = state;
            latestCommands = commands;
          }}
        />
        <Harness backend={backend} ui={ui} onUpdate={() => {}} />
      </>,
    );

    await waitFor(() => {
      expect(latestState?.status).toBe("ready");
      expect(latestState?.historyStatus).toBe("ready");
      expect(latestState?.identitiesStatus).toBe("unsupported");
    });

    // Two mounted views share ONE read per kind
    expect(counts.list).toBe(1);
    expect(counts.history).toBe(1);
    expect(counts.identities).toBe(1);
    expect(latestState!.model.allItems).toHaveLength(1);
    expect(latestState!.observedAt).not.toBeNull();

    // No functions embedded in state snapshot
    for (const value of Object.values(latestState!)) {
      expect(typeof value).not.toBe("function");
    }
    expect(typeof latestCommands!.runJob).toBe("function");

    view.unmount();
    setJobsStoreForTest(backend, null);
    setJobHistoryStoreForTest(backend, null);
    setScriptIdentitiesStoreForTest(backend, null);
  });

  it("refreshes on loops_changed event and stale-while-revalidates on reopen", async () => {
    let version = 1;
    const { backend, counts } = makeBackend({
      async onList() {
        return {
          companion_ready: true,
          scheduler: "systemd",
          loops: [makeLoopRow({ name: `Digest pass ${version}` })],
          candidates: [],
        };
      },
    });
    let latestState: JobsPageState | null = null;

    const first = render(
      <Harness backend={backend} onUpdate={({ state }) => { latestState = state; }} />,
    );
    await waitFor(() => {
      expect(latestState?.model.selectedJob?.name).toBe("Digest pass 1");
    });
    expect(counts.list).toBe(1);

    // Event-driven refresh
    version = 2;
    await act(async () => {
      notifyLoopsChanged();
    });
    await waitFor(() => {
      expect(latestState?.model.selectedJob?.name).toBe("Digest pass 2");
    });
    expect(counts.list).toBe(2);

    // Close all viewers, then reopen: keeps previous rows standing while refreshing
    first.unmount();
    version = 3;
    let resolveReopen: ((value: LoopsList) => void) | null = null;
    const { backend: reopenBackend } = { backend };
    const origInvoke = reopenBackend.invoke.bind(reopenBackend);
    vi.spyOn(reopenBackend, "invoke").mockImplementation(((command: string, args?: Record<string, unknown>) => {
      if (command === "loops_list") {
        counts.list += 1;
        return new Promise<LoopsList>((resolve) => {
          resolveReopen = resolve;
        });
      }
      return origInvoke(command, args);
    }) as LoopsBackend["invoke"]);

    let seenDuringReopen: string | undefined;
    const second = render(
      <Harness
        backend={reopenBackend}
        onUpdate={({ state }) => {
          latestState = state;
          if (!seenDuringReopen && state.status === "ready") {
            seenDuringReopen = state.model.selectedJob?.name;
          }
        }}
      />,
    );

    // Previous reading stays visible while background refresh is in flight
    expect(seenDuringReopen).toBe("Digest pass 2");
    await waitFor(() => {
      expect(resolveReopen).not.toBeNull();
    });

    await act(async () => {
      resolveReopen!({
        companion_ready: true,
        scheduler: "systemd",
        loops: [makeLoopRow({ name: "Digest pass 3" })],
        candidates: [],
      });
    });

    await waitFor(() => {
      expect(latestState?.model.selectedJob?.name).toBe("Digest pass 3");
    });

    second.unmount();
    setJobsStoreForTest(backend, null);
    setJobHistoryStoreForTest(backend, null);
    setScriptIdentitiesStoreForTest(backend, null);
  });

  it("retries once on reopen after a failed read and invalidates stores on mutations", async () => {
    let shouldFail = true;
    const { backend, counts } = makeBackend({
      async onList() {
        if (shouldFail) throw new Error("backend down");
        return {
          companion_ready: true,
          scheduler: "systemd",
          loops: [makeLoopRow()],
          candidates: [],
        };
      },
    });
    let latestState: JobsPageState | null = null;
    let latestCommands: JobsPageCommands | null = null;

    const first = render(
      <Harness
        backend={backend}
        onUpdate={({ state, commands }) => {
          latestState = state;
          latestCommands = commands;
        }}
      />,
    );
    await waitFor(() => {
      expect(latestState?.status).toBe("unavailable");
      expect(latestState?.error).toBe("Could not refresh jobs from this machine.");
    });
    expect(counts.list).toBe(1);
    first.unmount();

    // Next open retries and succeeds
    shouldFail = false;
    const second = render(
      <Harness
        backend={backend}
        onUpdate={({ state, commands }) => {
          latestState = state;
          latestCommands = commands;
        }}
      />,
    );
    await waitFor(() => {
      expect(latestState?.status).toBe("ready");
      expect(latestState?.model.allItems).toHaveLength(1);
    });
    expect(counts.list).toBe(2);

    // Running a job invokes loops_run and invalidates both JobsStore and JobHistoryStore
    const listBefore = counts.list;
    const historyBefore = counts.history;
    await act(async () => {
      const res = await latestCommands!.runJob("loop-alpha", "Digest check");
      expect(res.ok).toBe(true);
    });
    await waitFor(() => {
      expect(counts.list).toBe(listBefore + 1);
      expect(counts.history).toBe(historyBefore + 1);
    });
    expect(counts.mutations).toContain("loops_run");

    second.unmount();
    setJobsStoreForTest(backend, null);
    setJobHistoryStoreForTest(backend, null);
    setScriptIdentitiesStoreForTest(backend, null);
  });
});
