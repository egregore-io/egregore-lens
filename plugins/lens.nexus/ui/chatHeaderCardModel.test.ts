import { describe, expect, it } from "vitest";
import { selectSessionRunningAccount } from "./agentAccountStore";
import {
  CARD_SECTION_ORDER,
  DEFAULT_PREFERENCES,
  deriveContextFullness,
  filterCardFiles,
  filterCardTickets,
  formatAgentStatusLine,
  formatHelperElapsed,
  groupCardTickets,
  moveEditorSectionUp,
  moveSection,
  parseStoredPreferences,
  resolveEditorSections,
  resolveOfferedSections,
  resolveVisibleSections,
  selectCardSummary,
  serializeStoredPreferences,
  toggleSectionVisibility,
  type ChatHeaderCardInputs,
} from "./chatHeaderCardModel";
import { inboxItemsFromStreamRows, summarizeLaneInbox } from "./laneInbox";
import type { NexusRuntime } from "./model";
import { parseRuntimeSnapshotFrame } from "./runtimeSnapshot";
import type { NexusStreamRow } from "./sessionStreamStore";

function makeInputs(overrides: Partial<ChatHeaderCardInputs> = {}): ChatHeaderCardInputs {
  return {
    agent: {
      agentId: "agent-a",
      sessionId: "session-a",
      node: null,
      name: "Builder",
      avatarSeed: "Builder",
      harness: "Claude Code",
      currentWork: "Updating layout",
      remote: false,
      offline: false,
      status: { tone: "working", label: "Working" },
      signInRequired: false,
      canOpenProfile: true,
    },
    files: [
      { id: "f1", name: "app.tsx", path: "src/app.tsx", action: "edited" },
      { id: "f2", name: "notes.md", path: "docs/notes.md", action: "created" },
      { id: "f3", name: "readme.md", path: "README.md", action: "read" },
    ],
    tickets: {
      available: true,
      status: "ready",
      items: [
        { id: "i1", ref: "WORK-1", title: "First item", stage: "In Progress", active: true },
        { id: "i2", ref: "WORK-2", title: "Second item", stage: "In Review", active: false },
        { id: "i3", ref: "WORK-3", title: "Third item", stage: "Todo", active: false },
        { id: "i4", ref: "WORK-4", title: "Fourth item", stage: "Todo", active: false },
      ],
    },
    helpers: [
      { id: "h1", name: "Researcher", task: "Reading files", model: "fast", startedAt: 1000 },
      { id: "h2", name: "Verifier", task: "Checking tests", startedAt: 2000 },
    ],
    inbox: {
      known: true,
      count: 2,
      unreadCount: 1,
      preview: "Reviewer: Ready for check",
    },
    shell: {
      offered: true,
      open: false,
      waiting: false,
    },
    ...overrides,
  };
}

function runtimeWithContext(context: Record<string, unknown>): NexusRuntime {
  const unknown = { status: "unknown", capability: "unverified" };
  return {
    agentId: "agent-a",
    runtimeId: "session-a",
    harness: "claude",
    active: true,
    presence: "online",
    modelReport: {
      backend: "claude",
      observerActive: true,
      reportRevision: 1,
      configured: unknown,
      turnSelected: unknown,
      responseReported: unknown,
      telemetry: {
        usage: unknown,
        quota: unknown,
        context: {
          status: "observed",
          capability: "supported",
          observation: {
            metadata: {
              source: "harness",
              nativeSessionId: "native-1",
              observedAt: 10_000,
            },
            ...context,
          },
        },
      },
    },
  } as unknown as NexusRuntime;
}

describe("chatHeaderCardModel", () => {
  it("converts remaining context percent to used percent and flags high usage at 80%", () => {
    const mid = deriveContextFullness(
      runtimeWithContext({
        remainingPercent: { value: 64, provenance: "native" },
        usedTokens: { value: 72_000, provenance: "native" },
        effectiveCapacityTokens: { value: 200_000, provenance: "native" },
      }),
      false,
    );
    expect(mid).toEqual({
      kind: "observed",
      usedPercent: 36,
      warning: false,
      remainingLabel: "64% remaining",
      tokensLabel: "72k of 200k tokens",
    });

    const high = deriveContextFullness(
      runtimeWithContext({
        usedPercent: { value: 84.4, provenance: "native" },
      }),
      false,
    );
    expect(high).toMatchObject({
      kind: "observed",
      usedPercent: 84,
      warning: true,
    });

    const ratio = deriveContextFullness(
      runtimeWithContext({
        remainingTokens: { value: 40_000, provenance: "derived", basis: "remaining_minus_used" },
        effectiveCapacityTokens: { value: 200_000, provenance: "derived", basis: "model_limit" },
      }),
      false,
    );
    expect(ratio).toMatchObject({
      kind: "observed",
      usedPercent: 80,
      warning: true,
      tokensLabel: "160k of 200k tokens",
    });
  });

  it("names the limit the percent counts against when it is lower than the model's window", () => {
    const label = (used: number, percent: number) => deriveContextFullness(
      runtimeWithContext({
        usedPercent: { value: percent, provenance: "native" },
        usedTokens: { value: used, provenance: "derived", basis: "input_plus_cache" },
        effectiveCapacityTokens: { value: 1_000_000, provenance: "native" },
      }),
      false,
    );
    expect(label(348_000, 87)).toMatchObject({ usedPercent: 87, tokensLabel: "348k of 400k tokens" });
    expect(label(348_000, 35)).toMatchObject({ tokensLabel: "348k of 1M tokens" });
    expect(label(30_000, 8)).toMatchObject({ tokensLabel: "30k tokens" });
  });

  it("never fabricates context fullness when offline or unreported", () => {
    expect(deriveContextFullness(null, true)).toEqual({ kind: "offline" });
    expect(deriveContextFullness(null, false)).toEqual({ kind: "unreported" });
    expect(
      deriveContextFullness(
        runtimeWithContext({ remainingPercent: { value: 50, provenance: "native" } }),
        true,
      ),
    ).toEqual({ kind: "offline" });
  });

  it("omits Shell when local shells are unavailable and omits Tickets when Project Management is absent", () => {
    expect(
      resolveOfferedSections({ localShells: false, projectManagement: true }),
    ).not.toContain("shell");
    expect(
      resolveOfferedSections({ localShells: true, projectManagement: false }),
    ).not.toContain("tickets");
    expect(
      resolveOfferedSections({ localShells: true, projectManagement: true }),
    ).toEqual(CARD_SECTION_ORDER);
  });

  it("reorders, toggles, and migrates stored preferences cleanly", () => {
    const offered = resolveOfferedSections({ localShells: true, projectManagement: true });
    expect(resolveVisibleSections(undefined, offered)).toEqual({
      visible: offered,
      hidden: [],
    });

    const moved = moveSection(undefined, offered, 4, 1);
    expect(moved.slice(0, 3)).toEqual(["context", "subagents", "account"]);

    const hidden = toggleSectionVisibility(moved, offered, "outputs", false);
    expect(hidden).not.toContain("outputs");
    expect(resolveEditorSections(hidden, offered).at(-1)).toEqual({
      id: "outputs",
      visible: false,
    });

    const movedUp = moveEditorSectionUp(["context", "inbox", "shell"], offered, 2);
    expect(movedUp).toEqual(["context", "shell", "inbox"]);

    const migrated = parseStoredPreferences(
      JSON.stringify({ expanded: true, pinned: true, order: ["context", "outputs", "shell"] }),
    );
    expect(migrated).toEqual({
      expanded: true,
      pinned: true,
      order: ["context", "account", "outputs", "tickets", "shell"],
    });

    const persisted = parseStoredPreferences(
      serializeStoredPreferences({
        expanded: false,
        pinned: true,
        order: ["outputs", "shell"],
      }),
    );
    expect(persisted).toEqual({
      expanded: false,
      pinned: true,
      order: ["outputs", "shell"],
    });

    expect(parseStoredPreferences("{broken")).toEqual(DEFAULT_PREFERENCES);
  });

  it("filters files, groups tickets, and projects card summary", () => {
    const inputs = makeInputs();
    expect(filterCardFiles(inputs.files, "", "edited").map((f) => f.name)).toEqual(["app.tsx"]);
    expect(filterCardFiles(inputs.files, "notes", "all").map((f) => f.name)).toEqual(["notes.md"]);

    const allTickets = inputs.tickets.available ? inputs.tickets.items : [];
    expect(filterCardTickets(allTickets, "second").map((t) => t.ref)).toEqual(["WORK-2"]);
    expect(groupCardTickets(allTickets).map((g) => [g.label, g.items.length])).toEqual([
      ["In Progress", 1],
      ["In Review", 1],
      ["Todo", 2],
    ]);

    const summary = selectCardSummary(inputs, {
      expanded: true,
      pinned: true,
      order: undefined,
    });
    expect(summary.changedFilesCount).toBe(2);
    expect(summary.filesSummaryText).toBe("app.tsx");
    expect(
      selectCardSummary(makeInputs({ files: [] }), DEFAULT_PREFERENCES).filesSummaryText,
    ).toBe("Nothing in this turn");
    expect(summary.inlineTickets.map((t) => t.ref)).toEqual(["WORK-1", "WORK-2", "WORK-3"]);
    expect(summary.totalTicketsCount).toBe(4);
    expect(summary.helpersCount).toBe(2);
    expect(summary.helpersSummaryText).toBe("Researcher");
    expect(summary.inboxSummaryText).toBe("Reviewer: Ready for check");
  });

  it("extracts and summarizes inbox deliveries directly from stream rows", () => {
    const rows = new Map<string, NexusStreamRow>([
      [
        "r1",
        {
          role: "operator",
          when: 1_000,
          text: '<nexus from="Reviewer" kind="agent" scope="dm" id="m_1">First note</nexus>',
        },
      ],
      [
        "r2",
        {
          role: "operator",
          when: 2_000,
          text: '<nexus from="Coordinator" kind="agent" scope="dm" id="m_2">Second note</nexus>',
        },
      ],
    ]);
    const items = inboxItemsFromStreamRows(rows, "lane-a");
    const summary = summarizeLaneInbox(items, {
      since: 500,
      read: new Set(["m_1"]),
      dismissed: new Set(),
    });
    expect(summary.count).toBe(2);
    expect(summary.unreadCount).toBe(1);
    expect(summary.preview).toBe("Coordinator: Second note");
    expect(summary.quiet).toBe(false);
  });

  it("formats helper elapsed durations", () => {
    expect(formatHelperElapsed(10_000, 35_000)).toBe("25s");
    expect(formatHelperElapsed(10_000, 190_000)).toBe("3 min");
    expect(formatHelperElapsed(0, 5_400_000)).toBe("1h 30m");

    const sampleTime = new Date(2025, 0, 1, 16, 12, 0).getTime();
    expect(
      formatAgentStatusLine({ tone: "working", label: "Working", workingSince: sampleTime }),
    ).toBe("Working, since 16:12");
    expect(
      formatAgentStatusLine({ tone: "working", label: "Working", workingSince: null }),
    ).toBe("Working");
    expect(
      formatAgentStatusLine({ tone: "idle", label: "Quiet", workingSince: sampleTime }),
    ).toBe("Quiet");
  });

  it("projects all four running-session account cases honestly without leaking IDs or guessing from next start", () => {
    const workAccount = {
      id: "acc_01WORK000001",
      harness: "codex",
      label: "Work",
      profileMode: "isolated" as const,
      expectedHandle: "work@example.org",
      status: "active" as const,
      configVersion: 1,
      configDrifted: false,
      authRevision: 1,
      attachedIdentities: [{ agentId: "agent-a", name: "Builder" }],
      usage: {
        windows: [
          { label: "Week", weekly: true, percentLeft: 74, resetsAt: null },
          { label: "5 hours", weekly: false, percentLeft: 91, resetsAt: null },
        ],
        observedAt: null,
        stale: false,
      },
    };
    const personalAccount = {
      ...workAccount,
      id: "acc_01PERS000002",
      label: "Personal",
      expectedHandle: "personal@example.org",
      attachedIdentities: [],
      usage: {
        windows: [{ label: "Week", weekly: true, percentLeft: 42, resetsAt: null }],
        observedAt: null,
        stale: false,
      },
    };
    const readySnapshot = {
      status: "ready" as const,
      accounts: [workAccount, personalAccount],
      revision: 1,
    };

    // 1. Running session matches known account -> friendly name + tightest remaining allowance
    const matched = selectSessionRunningAccount({
      runtime: { ...runtimeWithContext({}), harness: "codex", accountLoginHandle: "work@example.org" },
      agentId: "agent-a",
      harness: "codex",
      remote: false,
      offline: false,
      stale: false,
      accountsSnapshot: readySnapshot,
    });
    expect(matched).toEqual({
      kind: "named",
      runningName: "Work",
      percentLeft: 74,
      nextStartName: null,
    });
    expect(selectCardSummary(makeInputs({ account: matched }), DEFAULT_PREFERENCES)).toMatchObject({
      accountSummaryText: "Work · 74% left",
      accountNextStartText: null,
    });

    // 2. Running session differs from assigned next-start account -> shows running + "next start: ..."
    const switched = selectSessionRunningAccount({
      runtime: { ...runtimeWithContext({}), harness: "codex", accountLoginHandle: "personal@example.org" },
      agentId: "agent-a",
      harness: "codex",
      remote: false,
      offline: false,
      stale: false,
      accountsSnapshot: readySnapshot,
    });
    expect(switched).toEqual({
      kind: "named",
      runningName: "Personal",
      percentLeft: 42,
      nextStartName: "Work",
    });
    expect(selectCardSummary(makeInputs({ account: switched }), DEFAULT_PREFERENCES)).toMatchObject({
      accountSummaryText: "Personal · 42% left",
      accountNextStartText: "next start: Work",
    });

    // 3. Nexus explicitly confirms host's own sign-in -> "This computer's login" (plus next start if changed)
    const hostOwn = selectSessionRunningAccount({
      runtime: { ...runtimeWithContext({}), harness: "codex", accountLoginHandle: "host_default" },
      agentId: "agent-a",
      harness: "codex",
      remote: false,
      offline: false,
      stale: false,
      accountsSnapshot: { status: "ready", accounts: [], revision: 1 },
    });
    expect(hostOwn).toEqual({
      kind: "host_own",
      runningName: null,
      percentLeft: null,
      nextStartName: null,
    });
    expect(selectCardSummary(makeInputs({ account: hostOwn }), DEFAULT_PREFERENCES)).toMatchObject({
      accountSummaryText: "This computer's login",
      accountNextStartText: null,
    });

    // 4. Missing, "unknown-login", or an ID that no account has -> "Not known yet", NEVER shows ID/unknown-login or pretends assigned is running
    for (const raw of [null, undefined, "", "unknown-login", "acc_01GONE000001"]) {
      const unknown = selectSessionRunningAccount({
        runtime: { ...runtimeWithContext({}), harness: "codex", accountLoginHandle: raw },
        agentId: "agent-a",
        harness: "codex",
        remote: false,
        offline: false,
        stale: false,
        accountsSnapshot: readySnapshot,
      });
      expect(unknown).toEqual({
        kind: "unknown",
        runningName: null,
        percentLeft: null,
        nextStartName: "Work",
      });
      const summary = selectCardSummary(makeInputs({ account: unknown }), DEFAULT_PREFERENCES);
      expect(summary.accountSummaryText).toBe("Not known yet");
      expect(summary.accountNextStartText).toBe("next start: Work");
    }

    // The number of the account that the last request ran on is enough: the list knows its name.
    const own = readySnapshot.accounts[0]!;
    const usedOn = (accountRef: string, observedAt: number) => selectSessionRunningAccount({
      runtime: {
        ...runtimeWithContext({}), harness: "codex", accountLoginHandle: "unknown-login", startedAt: 1_000,
        modelReport: { telemetry: { usage: { accountRef, observation: { metadata: { observedAt } } } } },
      } as never,
      agentId: "agent-a", harness: "codex", remote: false, offline: false, stale: false,
      accountsSnapshot: { ...readySnapshot, accounts: [{ ...own, id: "acc_01USED000001", label: "Second login", attachedIdentities: [] }, ...readySnapshot.accounts] },
    });
    expect(usedOn("acc_01USED000001", 2_000)).toMatchObject({ kind: "named", runningName: "Second login", nextStartName: "Work" });
    // A reading from before the present start, or a number that nobody knows, says nothing.
    expect(usedOn("acc_01USED000001", 500)).toMatchObject({ kind: "unknown", nextStartName: "Work" });
    expect(usedOn("acc_01GONE000001", 2_000)).toMatchObject({ kind: "unknown", runningName: null });

    // 5. accountLoginName present: uses accountLoginName text ("This computer's login" -> "This computer's login",
    //    or readable name), and an explicit null NEVER falls back to accountLoginHandle
    const explicitName = selectSessionRunningAccount({
      runtime: {
        ...runtimeWithContext({}),
        harness: "codex",
        accountLoginName: "personal@example.org",
        accountLoginHandle: "work@example.org",
      },
      agentId: "agent-a",
      harness: "codex",
      remote: false,
      offline: false,
      stale: false,
      accountsSnapshot: readySnapshot,
    });
    expect(explicitName).toEqual({
      kind: "named",
      runningName: "Personal",
      percentLeft: 42,
      nextStartName: "Work",
    });

    const explicitHostLogin = selectSessionRunningAccount({
      runtime: {
        ...runtimeWithContext({}),
        harness: "codex",
        accountLoginName: "This computer's login",
        accountLoginHandle: null,
      },
      agentId: "agent-a",
      harness: "codex",
      remote: false,
      offline: false,
      stale: false,
      accountsSnapshot: { status: "ready", accounts: [], revision: 1 },
    });
    expect(selectCardSummary(makeInputs({ account: explicitHostLogin }), DEFAULT_PREFERENCES)).toMatchObject({
      accountSummaryText: "This computer's login",
      accountNextStartText: null,
    });

    const explicitNullNoFallback = selectSessionRunningAccount({
      runtime: {
        ...runtimeWithContext({}),
        harness: "codex",
        accountLoginName: null,
        accountLoginHandle: "work@example.org",
      },
      agentId: "agent-a",
      harness: "codex",
      remote: false,
      offline: false,
      stale: false,
      accountsSnapshot: readySnapshot,
    });
    expect(explicitNullNoFallback).toEqual({
      kind: "unknown",
      runningName: null,
      percentLeft: null,
      nextStartName: "Work",
    });
    expect(
      selectCardSummary(makeInputs({ account: explicitNullNoFallback }), DEFAULT_PREFERENCES),
    ).toMatchObject({
      accountSummaryText: "Not known yet",
      accountNextStartText: "next start: Work",
    });

    // Runtime snapshot frame parser preserves explicit null accountLoginName separately from absent field
    const baseRow = {
      runtimeId: "session-a",
      agentId: "agent-a",
      harness: "codex",
      presence: "online",
      active: true,
      startedAt: 1000,
      accountLoginHandle: "work@example.org",
    };
    const absentFrame = parseRuntimeSnapshotFrame({
      t: "runtime.snapshot",
      subscriptionId: "sub-1",
      agentId: "agent-a",
      sequence: 1,
      runtimes: [baseRow],
    });
    expect(absentFrame.t).toBe("runtime.snapshot");
    if (absentFrame.t === "runtime.snapshot") {
      expect("accountLoginName" in absentFrame.runtimes[0]!).toBe(false);
    }
    const nullFrame = parseRuntimeSnapshotFrame({
      t: "runtime.snapshot",
      subscriptionId: "sub-1",
      agentId: "agent-a",
      sequence: 2,
      runtimes: [{ ...baseRow, accountLoginName: null }],
    });
    expect(nullFrame.t).toBe("runtime.snapshot");
    if (nullFrame.t === "runtime.snapshot") {
      expect("accountLoginName" in nullFrame.runtimes[0]!).toBe(true);
      expect(nullFrame.runtimes[0]!.accountLoginName).toBeNull();
    }
  });
});
