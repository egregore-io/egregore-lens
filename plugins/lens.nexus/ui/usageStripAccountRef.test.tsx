// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { makeNexusUsageStrip } from "./components/NexusUsageStrip";
import { harnessLabel, type NexusRuntime } from "./model";
import {
  loadNexusManagerPreferences,
  type AccountView,
  type PluginBackend,
} from "./nexusManagerApi";
import { parseRuntimeModelReport } from "./runtimeTelemetry";
import { mergeRuntimeQuotaByAccountRef, newestProxyQuota } from "./usageRuntimeQuota";

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

function makeAccount(overrides: Partial<AccountView> & { id: string; harness: string; label: string }): AccountView {
  return {
    profileMode: "isolated",
    expectedHandle: null,
    status: "active",
    signinHint: null,
    configVersion: 1,
    configDrifted: false,
    authRevision: 1,
    lastVerifiedAt: "2026-12-16T00:00:00Z",
    attachedIdentities: [],
    usage: {
      windows: [],
      observedAt: null,
      stale: false,
    },
    ...overrides,
  };
}

function makeObservedRuntime(opts: {
  runtimeId: string;
  agentId: string;
  harness: string;
  accountRef?: string;
  accountId?: string;
  source?: string;
  observedAtMs: number;
  windows: Array<{
    windowId: string;
    remainingPercent?: number;
    usedPercent?: number;
    resetsAt?: number;
    windowSeconds?: number;
  }>;
  remote?: boolean;
  node?: string;
}): NexusRuntime {
  const quotaSlot: Record<string, unknown> = {
    status: "observed",
    capability: "supported",
    observation: {
      metadata: {
        nativeSessionId: `native_${opts.runtimeId}`,
        source: opts.source ?? "native-statusline",
        observedAt: opts.observedAtMs,
      },
      providerId: opts.harness,
      ...(opts.accountId ? { accountId: opts.accountId } : {}),
      windows: opts.windows.map((w) => ({
        windowId: w.windowId,
        units: "percent",
        ...(w.remainingPercent !== undefined ? { remainingPercent: w.remainingPercent } : {}),
        ...(w.usedPercent !== undefined ? { usedPercent: w.usedPercent } : {}),
        ...(w.resetsAt !== undefined ? { resetsAt: w.resetsAt } : {}),
        ...(w.windowSeconds !== undefined ? { windowSeconds: w.windowSeconds } : {}),
      })),
    },
  };
  if (opts.accountRef !== undefined) {
    quotaSlot.accountRef = opts.accountRef;
  }
  return {
    runtimeId: opts.runtimeId,
    agentId: opts.agentId,
    harness: opts.harness,
    presence: "online",
    active: true,
    ...(opts.remote ? { remote: true } : {}),
    ...(opts.node ? { node: opts.node } : {}),
    modelReport: {
      backend: `${opts.harness}-native`,
      observerActive: true,
      reportRevision: 1,
      configured: { status: "unknown", capability: "supported" },
      turnSelected: { status: "unknown", capability: "supported" },
      responseReported: { status: "unknown", capability: "supported" },
      telemetry: {
        usage: { status: "unknown", capability: "unverified" },
        context: { status: "unknown", capability: "unverified" },
        quota: quotaSlot,
      },
    },
  };
}

it("uses the latest local proxy reading for the bound account only, independent of roster order", () => {
  const row = (runtimeId: string, accountRef: string | undefined, observedAtMs: number, percent: number) =>
    makeObservedRuntime({ runtimeId, agentId: runtimeId, harness: "agy", accountRef,
      accountId: accountRef ?? "personal", observedAtMs, source: "nexus.proxy.quota",
      windows: [{ windowId: "weekly", remainingPercent: percent }] });
  const old = row("first", "personal", 100, 40);
  const fresh = row("second", "personal", 200, 13.8);
  const work = row("third", "work", 300, 80);
  const unbound = row("fourth", undefined, 400, 90);
  const peer = row("peer", "personal", 500, 99);
  const rows = [fresh, work, old, unbound, { ...peer, remote: true }, { ...peer, node: "other" }];
  const read = (runtime: NexusRuntime) => parseRuntimeModelReport(runtime.modelReport).telemetry!.quota;
  const newest = (runtime: NexusRuntime) => newestProxyQuota(read(runtime), rows)?.observation;
  expect(newest(old)).toEqual(read(fresh).observation);
  expect(newest(fresh)).toEqual(read(fresh).observation);
  expect(newest(work)).toEqual(read(work).observation);
  expect(newest(unbound)).toEqual(read(unbound).observation);
  expect(read(old).observation?.windows[0].remainingPercent).toBe(40);
});

function makeFakeStore(initialRuntimes: readonly NexusRuntime[]) {
  let runtimes = initialRuntimes;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot() {
      return { runtimes };
    },
    setRuntimes(next: readonly NexusRuntime[]) {
      runtimes = next;
      for (const listener of listeners) listener();
    },
  };
}

describe("usage strip account_ref-only runtime quota merge & multi-account invariants", () => {
  it("never guesses from provider/harness, accountId, or attached agent when telemetry.quota.accountRef is absent", () => {
    const nowMs = Date.now();
    const soleClaude = makeAccount({
      id: "acc_01CLAUDE_A",
      harness: "claude",
      label: "Work",
      expectedHandle: "supervisor@example.com",
      attachedIdentities: [{ agentId: "agt_01TRACKER", name: "tracker", presence: "online" }],
    });

    // Runtime matches harness, agentId in attachedIdentities, AND observation.accountId === expectedHandle,
    // yet lacks explicit telemetry.quota.accountRef -> MUST NOT merge.
    const runtimeWithoutRef = makeObservedRuntime({
      runtimeId: "s_no_ref",
      agentId: "agt_01TRACKER",
      harness: "claude",
      accountId: "supervisor@example.com",
      observedAtMs: nowMs,
      windows: [{ windowId: "five_hour", remainingPercent: 44, windowSeconds: 18_000 }],
    });

    const merged = mergeRuntimeQuotaByAccountRef([soleClaude], [runtimeWithoutRef]);
    expect(merged[0]!.usage.windows).toEqual([]);
    expect(merged[0]!.usage.observedAt).toBeNull();
  });

  it("ignores remote runtimes and cross-provider accountRef mismatches", () => {
    const nowMs = Date.now();
    const claude = makeAccount({
      id: "acc_01CLAUDE_A",
      harness: "claude",
      label: "Work",
    });

    const remoteRuntime = makeObservedRuntime({
      runtimeId: "s_remote",
      agentId: "agt_01REMOTE",
      harness: "claude",
      accountRef: "acc_01CLAUDE_A",
      observedAtMs: nowMs,
      remote: true,
      node: "other-computer",
      windows: [{ windowId: "five_hour", remainingPercent: 31, windowSeconds: 18_000 }],
    });
    const wrongProviderRuntime = makeObservedRuntime({
      runtimeId: "s_wrong_harness",
      agentId: "agt_01CODEX",
      harness: "codex",
      accountRef: "acc_01CLAUDE_A",
      observedAtMs: nowMs,
      windows: [{ windowId: "five_hour", remainingPercent: 19, windowSeconds: 18_000 }],
    });

    const merged = mergeRuntimeQuotaByAccountRef([claude], [remoteRuntime, wrongProviderRuntime]);
    expect(merged[0]!.usage.windows).toEqual([]);
  });

  it("merges two identically named accounts on one provider strictly by accountRef, preserves a missing reading, and keeps readings intact across reordering", async () => {
    const nowMs = Date.now();
    const resetA = Math.floor((nowMs + 2.5 * 3600_000) / 1000);
    const resetB = Math.floor((nowMs + 5.5 * 3600_000) / 1000);

    const accA = makeAccount({
      id: "acc_01CLAUDE_1",
      harness: "claude",
      label: "Shared Team",
    });
    const accB = makeAccount({
      id: "acc_01CLAUDE_2",
      harness: "claude",
      label: "Shared Team",
    });
    const accC = makeAccount({
      id: "acc_01CLAUDE_3",
      harness: "claude",
      label: "Shared Team",
    });

    // Only accA and accB have observed runtime quota (with distinct windows);
    // accC has NO reading and must remain unavailable without inheriting A or B.
    const store = makeFakeStore([
      makeObservedRuntime({
        runtimeId: "s_1",
        agentId: "agt_1",
        harness: "claude",
        accountRef: "acc_01CLAUDE_1",
        observedAtMs: nowMs,
        windows: [
          { windowId: "seven_day", remainingPercent: 84, resetsAt: resetA, windowSeconds: 604_800 },
          { windowId: "five_hour", remainingPercent: 62, resetsAt: resetA, windowSeconds: 18_000 },
        ],
      }),
      makeObservedRuntime({
        runtimeId: "s_2",
        agentId: "agt_2",
        harness: "claude",
        accountRef: "acc_01CLAUDE_2",
        observedAtMs: nowMs,
        windows: [
          { windowId: "seven_day", usedPercent: 77, resetsAt: resetB, windowSeconds: 604_800 },
          { windowId: "five_hour", usedPercent: 88, resetsAt: resetB, windowSeconds: 18_000 },
        ],
      }),
    ]);

    const backend: PluginBackend = {
      invoke: vi.fn(async (cmd: string) => {
        if (cmd === "accounts_list") {
          return { providerAvailable: true, accounts: [accA, accB, accC] };
        }
        throw new Error(`unexpected ${cmd}`);
      }) as PluginBackend["invoke"],
    };

    const Strip = makeNexusUsageStrip({
      ctx: { backend, nav: { openSurface: vi.fn() } },
      store,
    } as never);

    render(<Strip />);
    const trigger = await screen.findByRole("button", { name: "Open usage quick view" });
    const meters = () => [...trigger.querySelectorAll(".lens-rl-meter")];

    expect(meters().map((el) => el.getAttribute("data-account-ref"))).toEqual([
      "acc_01CLAUDE_1",
      "acc_01CLAUDE_2",
      "acc_01CLAUDE_3",
    ]);
    expect(meters().map((el) => el.getAttribute("data-unavailable"))).toEqual([
      "false",
      "false",
      "true",
    ]);
    expect(meters()[0]!.getAttribute("aria-label")).toMatch(/Claude Code 1 · Shared Team.*84% left.*62% left/);
    expect(meters()[1]!.getAttribute("aria-label")).toMatch(/Claude Code 2 · Shared Team.*23% left.*12% left/);
    expect(meters()[2]!.getAttribute("aria-label")).toMatch(/Claude Code 3 · Shared Team.*Usage unavailable/);

    // Reorder account 2 before account 1 in Edit strip and verify immutable account_ref pins + distinct windows follow.
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Edit strip" }));
    fireEvent.click(screen.getByRole("button", { name: "Move Claude Code 2 · Shared Team earlier" }));

    expect(meters().map((el) => el.getAttribute("data-account-ref"))).toEqual([
      "acc_01CLAUDE_2",
      "acc_01CLAUDE_1",
      "acc_01CLAUDE_3",
    ]);
    expect(meters()[0]!.getAttribute("aria-label")).toMatch(/Claude Code 2 · Shared Team.*23% left.*12% left/);
    expect(meters()[1]!.getAttribute("aria-label")).toMatch(/Claude Code 1 · Shared Team.*84% left.*62% left/);
    expect(meters()[2]!.getAttribute("data-unavailable")).toBe("true");
    expect(loadNexusManagerPreferences().pinnedAccountRefs).toEqual([
      "acc_01CLAUDE_2",
      "acc_01CLAUDE_1",
      "acc_01CLAUDE_3",
    ]);

    // Live runtime quota update for accC arrives later -> only accC updates reactively.
    act(() => {
      store.setRuntimes([
        ...store.getSnapshot().runtimes,
        makeObservedRuntime({
          runtimeId: "s_3",
          agentId: "agt_3",
          harness: "claude",
          accountRef: "acc_01CLAUDE_3",
          observedAtMs: nowMs + 5_000,
          windows: [{ windowId: "five_hour", remainingPercent: 95, windowSeconds: 18_000 }],
        }),
      ]);
    });
    expect(meters()[2]!.getAttribute("data-unavailable")).toBe("false");
    expect(meters()[2]!.getAttribute("aria-label")).toMatch(/Claude Code 3 · Shared Team.*95% left/);
  });

  it("prefers fresher Gateway readings over older runtime observations, and overlays fresher runtime observations over stale Gateway readings", () => {
    const olderMs = Date.parse("2026-12-16T00:00:00Z");
    const newerMs = Date.parse("2026-12-16T01:00:00Z");

    const freshGateway = makeAccount({
      id: "acc_01FRESH",
      harness: "codex",
      label: "Fresh",
      usage: {
        windows: [{ label: "Week", weekly: true, percentLeft: 90, resetsAt: null }],
        observedAt: new Date(newerMs).toISOString(),
        stale: false,
      },
    });
    const staleOlderGateway = makeAccount({
      id: "acc_01STALE_OLD",
      harness: "codex",
      label: "Stale Older",
      usage: {
        windows: [{ label: "Week", weekly: true, percentLeft: 90, resetsAt: null }],
        observedAt: new Date(olderMs).toISOString(),
        stale: true,
      },
    });
    const staleNewerGateway = makeAccount({
      id: "acc_01STALE_NEW",
      harness: "codex",
      label: "Stale Newer",
      usage: {
        windows: [{ label: "Week", weekly: true, percentLeft: 80, resetsAt: null }],
        observedAt: new Date(newerMs).toISOString(),
        stale: true,
      },
    });

    const merged = mergeRuntimeQuotaByAccountRef(
      [freshGateway, staleOlderGateway, staleNewerGateway],
      [
        makeObservedRuntime({
          runtimeId: "s_older_fresh",
          agentId: "agt_1",
          harness: "codex",
          accountRef: "acc_01FRESH",
          observedAtMs: olderMs,
          windows: [{ windowId: "seven_day", remainingPercent: 40, windowSeconds: 604_800 }],
        }),
        makeObservedRuntime({
          runtimeId: "s_fresher",
          agentId: "agt_2",
          harness: "codex",
          accountRef: "acc_01STALE_OLD",
          observedAtMs: newerMs,
          windows: [{ windowId: "seven_day", remainingPercent: 55, windowSeconds: 604_800 }],
        }),
        makeObservedRuntime({
          runtimeId: "s_older_stale",
          agentId: "agt_3",
          harness: "codex",
          accountRef: "acc_01STALE_NEW",
          observedAtMs: olderMs,
          windows: [{ windowId: "seven_day", remainingPercent: 15, windowSeconds: 604_800 }],
        }),
      ],
    );

    expect(merged[0]!.usage.windows[0]!.percentLeft).toBe(90);
    expect(merged[1]!.usage.windows[0]!.percentLeft).toBe(55);
    expect(merged[1]!.usage.stale).toBe(false);
    expect(merged[2]!.usage.windows[0]!.percentLeft).toBe(80);
    expect(merged[2]!.usage.stale).toBe(true);
  });

  it("displays 'Antigravity' (never lowercase 'antigravity') in harnessLabel and NexusUsageQuickView, and runs cooldown-safe refreshUsage only for active Antigravity accounts missing readings", async () => {
    expect(harnessLabel("antigravity")).toBe("Antigravity");
    expect(harnessLabel("agy")).toBe("Antigravity");

    const agyActive = makeAccount({
      id: "acc_01AGY_ACTIVE",
      harness: "antigravity",
      label: "Main Agy",
      status: "active",
    });
    const agyPending = makeAccount({
      id: "acc_01AGY_PENDING",
      harness: "antigravity",
      label: "Pending Agy",
      status: "pending_signin",
    });

    const refreshCalls: string[] = [];
    const backend: PluginBackend = {
      invoke: vi.fn(async (cmd: string, payload?: unknown) => {
        if (cmd === "accounts_list") {
          return { providerAvailable: true, accounts: [agyActive, agyPending] };
        }
        if (cmd === "accounts_refresh_usage") {
          const id = String((payload as { id: string }).id);
          refreshCalls.push(id);
          return {
            ...agyActive,
            id,
            usage: {
              windows: [{ label: "5-hour", weekly: false, percentLeft: 64, resetsAt: null }],
              observedAt: new Date().toISOString(),
              stale: false,
            },
          };
        }
        throw new Error(`unexpected ${cmd}`);
      }) as PluginBackend["invoke"],
    };

    const Strip = makeNexusUsageStrip({
      ctx: { backend, nav: { openSurface: vi.fn() } },
    } as never);

    const first = render(<Strip />);
    const trigger = await screen.findByRole("button", { name: "Open usage quick view" });
    await vi.waitFor(() => {
      expect(trigger.querySelector("[data-account-ref='acc_01AGY_ACTIVE']")?.getAttribute("aria-label")).toContain(
        "64% left",
      );
    });
    expect(refreshCalls).toEqual(["acc_01AGY_ACTIVE"]);

    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Usage" });
    expect(within(dialog).getByRole("heading", { name: /Antigravity/ })).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/\bantigravity\b/);

    // Remounting within the cooldown window must not re-invoke accounts_refresh_usage.
    first.unmount();
    render(<Strip />);
    await screen.findByTestId("nexus-usage-strip");
    expect(refreshCalls).toEqual(["acc_01AGY_ACTIVE"]);
  });
});
