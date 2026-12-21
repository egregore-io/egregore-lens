// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildSessionWedgeEvidence,
  SessionWedgeCheckBand,
  WedgeCheckStrip,
} from "./components/WedgeCheckStrip";
import {
  _resetAttachedTerminalSnapshotsForTest,
  createNexusTerminalProvider,
  readAttachedTerminalScreenSnapshot,
  redrawAttachedTerminal,
  sendAttachedTerminalKey,
  stripAnsiForScreenTail,
  type AttachedTerminalScreenSnapshot,
} from "./terminalProvider";
import {
  evaluateHarnessWedgeCheck,
  resolveWedgeHarnessKind,
  type AgentDoctorSnapshot,
  type WedgeEvidence,
} from "./wedgeCheck";

const NOT_ATTACHED: AttachedTerminalScreenSnapshot = { attached: false };
const NOW_MS = 1_797_600_000_000;

function baseEvidence(overrides: Partial<WedgeEvidence> = {}): WedgeEvidence {
  return {
    harness: "claude",
    transport: "pty",
    presence: "busy",
    runtimeActive: true,
    runtimeStopped: false,
    nowMs: NOW_MS,
    lastActivityAtMs: NOW_MS - 420_000, // 7 min silent
    proxyRouted: true,
    proxyInFlight: false,
    activeToolRunning: false,
    backgroundTaskRunning: false,
    subagentRunning: false,
    pendingQueueCount: 0,
    oldestPendingQueueAgeSecs: null,
    pendingHitlCount: 0,
    terminal: NOT_ATTACHED,
    ...overrides,
  };
}

describe("per-harness wedge checks in Lens Nexus plugin", () => {
  beforeEach(() => {
    _resetAttachedTerminalSnapshotsForTest();
  });

  afterEach(() => {
    cleanup();
  });

  it("1. Silence alone NEVER labels any of the 7 harnesses as wedged (shows plain facts only)", () => {
    const cases: Array<{ harness: string; transport: string }> = [
      { harness: "agy", transport: "pty" },
      { harness: "claude", transport: "pty" },
      { harness: "codex", transport: "app_server" },
      { harness: "codex", transport: "acp" },
      { harness: "opencode", transport: "plugin" },
      { harness: "hermes", transport: "gateway" },
      { harness: "pi", transport: "pty" },
    ];

    for (const { harness, transport } of cases) {
      const verdict = evaluateHarnessWedgeCheck(
        baseEvidence({
          harness,
          transport,
          presence: "busy",
          runtimeActive: true,
          lastActivityAtMs: NOW_MS - 600_000, // 10 min silent, live process, zero fault evidence
          terminal: NOT_ATTACHED,
        }),
      );
      expect(verdict.kind).toBe("plain_fact");
      if (verdict.kind !== "plain_fact") continue;
      expect(verdict.headline.toLowerCase()).not.toContain("wedged");
      expect(verdict.headline).toContain("No output for 10 min");
      expect(verdict.facts).toContain("process alive");
    }
  });

  it("2. Active proxy, tool, background task, subagent, or surfaced HITL keeps verdict active", () => {
    const activeCases: Array<Partial<WedgeEvidence>> = [
      { proxyInFlight: true, proxyLastActivityAgeSecs: 45 },
      { activeToolRunning: true },
      { backgroundTaskRunning: true },
      { subagentRunning: true },
      { pendingHitlCount: 1 },
      { presence: "offline" },
      { runtimeStopped: true },
    ];
    for (const override of activeCases) {
      expect(evaluateHarnessWedgeCheck(baseEvidence(override))).toEqual({ kind: "active" });
    }
  });

  it("3. Headed agy (idle composer-focus): confirms wedged only with attached screen evidence; shows 'terminal: not attached' when unattached", () => {
    // Unattached: idle with pending deliveries >= 60s -> plain_fact + "terminal: not attached" (no false diagnosis).
    const unattached = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "agy",
        transport: "pty",
        presence: "online",
        lastActivityAtMs: NOW_MS - 180_000,
        pendingQueueCount: 2,
        oldestPendingQueueAgeSecs: 120,
        terminal: NOT_ATTACHED,
      }),
    );
    expect(unattached.kind).toBe("plain_fact");
    if (unattached.kind === "plain_fact") {
      expect(unattached.facts).toContain("terminal: not attached");
      expect(unattached.actions.map((a) => a.id)).toContain("open_terminal");
      expect(unattached.actions.map((a) => a.id)).toContain("reconcile_queue");
    }

    // Attached terminal shows unsubmitted composer / queued banner while idle >= 60s -> confirmed_wedged!
    const attachedStuck = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "agy",
        transport: "pty",
        presence: "online",
        lastActivityAtMs: NOW_MS - 180_000,
        pendingQueueCount: 2,
        oldestPendingQueueAgeSecs: 120,
        terminal: {
          attached: true,
          attachId: "att_scout",
          screenTail: "Queued (2) · Press Enter to send",
          lastOutputAtMs: NOW_MS - 180_000,
          deliveryHeld: false,
          cols: 120,
          rows: 40,
          exited: false,
        },
      }),
    );
    expect(attachedStuck.kind).toBe("confirmed_wedged");
    if (attachedStuck.kind === "confirmed_wedged") {
      expect(attachedStuck.harnessKind).toBe("agy");
      expect(attachedStuck.reason).toContain("composer");
      expect(attachedStuck.actions.map((a) => a.id)).toEqual([
        "redraw",
        "nudge_submit",
        "reconcile_queue",
        "open_terminal",
        "resume",
      ]);
    }
  });

  it("4. Headed Claude, Codex TUI, Codex ACP (direct/no-proxy), OpenCode, Hermes, and pi each apply harness-specific rules and fixes", () => {
    // Claude: blocking TUI dialog on attached screen -> confirmed_wedged with Redraw + Open terminal + Interrupt + Resume.
    const claudeDialog = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "claude",
        presence: "busy",
        terminal: {
          attached: true,
          attachId: "att_claude",
          screenTail: "Do you trust the files in this folder? Press Enter to continue",
          lastOutputAtMs: NOW_MS - 400_000,
          deliveryHeld: false,
          cols: 120,
          rows: 40,
          exited: false,
        },
      }),
    );
    expect(claudeDialog.kind).toBe("confirmed_wedged");
    if (claudeDialog.kind === "confirmed_wedged") {
      expect(claudeDialog.actions.map((a) => a.id)).toEqual([
        "redraw",
        "open_terminal",
        "interrupt",
        "resume",
      ]);
    }

    // Codex TUI: setup screen on attached viewer -> confirmed_wedged with Open terminal + Redraw + Resume.
    const codexTui = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "codex",
        transport: "app_server",
        presence: "online",
        lastActivityAtMs: NOW_MS - 10_000,
        terminal: {
          attached: true,
          attachId: "att_codex",
          screenTail: "Welcome to Codex — Please sign in to continue",
          lastOutputAtMs: NOW_MS - 10_000,
          deliveryHeld: false,
          cols: 120,
          rows: 40,
          exited: false,
        },
      }),
    );
    expect(codexTui.kind).toBe("confirmed_wedged");
    if (codexTui.kind === "confirmed_wedged") {
      expect(codexTui.harnessKind).toBe("codex_tui");
      expect(codexTui.actions.map((a) => a.id)).toEqual(["open_terminal", "redraw", "resume"]);
    }

    // Codex ACP (headless direct, no proxy): dead transport -> confirmed_wedged with Resume ONLY (never PTY redraw or Open terminal).
    expect(resolveWedgeHarnessKind("codex", "acp")).toBe("codex_acp");
    const codexAcp = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "codex",
        transport: "acp",
        presence: "not_responding",
        runtimeActive: false,
        proxyRouted: false,
      }),
    );
    expect(codexAcp.kind).toBe("confirmed_wedged");
    if (codexAcp.kind === "confirmed_wedged") {
      expect(codexAcp.facts).toContain("transport: headless ACP");
      expect(codexAcp.facts).toContain("proxy: direct");
      expect(codexAcp.facts).not.toContain("terminal: not attached");
      expect(codexAcp.actions.map((a) => a.id)).toEqual(["resume"]);
    }

    // OpenCode: stale native busy holding queue >= 60s with affirmative proxyRouted=true & proxyInFlight=false -> confirmed_wedged.
    const opencode = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "opencode",
        transport: "plugin",
        presence: "busy",
        lastActivityAtMs: NOW_MS - 120_000,
        pendingQueueCount: 1,
        oldestPendingQueueAgeSecs: 90,
        proxyRouted: true,
        proxyInFlight: false,
      }),
    );
    expect(opencode.kind).toBe("confirmed_wedged");
    if (opencode.kind === "confirmed_wedged") {
      expect(opencode.actions.map((a) => a.id)).toEqual(["reconcile_queue", "interrupt", "resume"]);
      expect(opencode.actions.find((a) => a.id === "reconcile_queue")?.label).toBe("Refresh queue");
      expect(opencode.actions.map((a) => a.id)).not.toContain("redraw");
      expect(opencode.actions.map((a) => a.id)).not.toContain("nudge_submit");
    }

    // OpenCode with UNKNOWN proxy state (proxyRouted/proxyInFlight undefined) MUST stay plain_fact, never confirmed_wedged!
    const opencodeUnknownProxy = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "opencode",
        transport: "plugin",
        presence: "busy",
        lastActivityAtMs: NOW_MS - 120_000,
        pendingQueueCount: 1,
        oldestPendingQueueAgeSecs: 90,
        proxyRouted: undefined,
        proxyInFlight: undefined,
      }),
    );
    expect(opencodeUnknownProxy.kind).toBe("plain_fact");

    // Hermes: gateway socket unresponsive -> confirmed_wedged with Resume (no PTY keystrokes).
    const hermes = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "hermes",
        transport: "gateway",
        presence: "not_responding",
        runtimeActive: true,
      }),
    );
    expect(hermes.kind).toBe("confirmed_wedged");
    if (hermes.kind === "confirmed_wedged") {
      expect(hermes.facts).toContain("transport: Hermes gateway socket");
      expect(hermes.actions.map((a) => a.id)).toEqual(["resume"]);
    }

    // pi: raw PTY always surfaces "approvals not observable" honestly.
    const piPlain = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "pi",
        transport: "pty",
        presence: "busy",
        runtimeActive: true,
        lastActivityAtMs: NOW_MS - 420_000,
      }),
    );
    expect(piPlain.kind).toBe("plain_fact");
    if (piPlain.kind === "plain_fact") {
      expect(piPlain.facts).toContain("approvals not observable");
      expect(piPlain.facts).toContain("terminal: not attached");
      expect(piPlain.actions.map((a) => a.id)).toEqual(["open_terminal"]);
    }
  });

  it("5. Terminal snapshot reader is strictly read-only, bounded, never auto-attaches, and supports click-only redraw/nudge when attached", async () => {
    const invoke = vi.fn(async (verb: string, _args?: object) => {
      if (verb === "terminal_attach") return { attachId: "att_1" };
      return { ok: true };
    });
    const listeners: Array<(event: unknown) => void> = [];
    const emitTerminal = (event: unknown) => {
      for (const listener of [...listeners]) listener(event);
    };
    const provider = createNexusTerminalProvider({
      backend: { invoke: invoke as <T = unknown>(verb: string, args?: object) => Promise<T> },
      events: {
        on: (_stream, handler) => {
          listeners.push(handler);
          return () => {
            const idx = listeners.indexOf(handler);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
      },
    });

    // Before any terminal attaches: returns { attached: false } with ZERO terminal_attach IPC calls!
    expect(readAttachedTerminalScreenSnapshot("s_scout")).toEqual({ attached: false });
    expect(invoke).not.toHaveBeenCalled();
    expect(await redrawAttachedTerminal("s_scout")).toBe(false);
    expect(await sendAttachedTerminalKey("s_scout", "\r")).toBe(false);
    expect(invoke).not.toHaveBeenCalled();

    // Once user attaches a terminal, passive screen buffer tracks ANSI-stripped tail bounded to 4096 chars.
    const endpointId = `session:${JSON.stringify(["http://127.0.0.1:4100", "a_scout", "s_scout"])}`;
    const conn = await provider.connect({ providerId: "nexus", endpointId });
    emitTerminal({ attachId: "att_1", seq: 1, kind: "resize", cols: 120, rows: 40 });
    const noisyAnsi = `\x1b[32m${"A".repeat(5000)}\x1b[0m\r\nQueued (1) · Press Enter to send`;
    emitTerminal({
      attachId: "att_1",
      seq: 2,
      kind: "output",
      chunk: btoa(noisyAnsi),
    });

    await waitFor(() => {
      const s = readAttachedTerminalScreenSnapshot("s_scout");
      expect(s.attached && s.screenTail.includes("Queued (1)")).toBe(true);
    });
    const snap = readAttachedTerminalScreenSnapshot("s_scout");
    expect(snap.attached).toBe(true);
    if (snap.attached) {
      expect(snap.screenTail.length).toBeLessThanOrEqual(4096);
      expect(snap.screenTail).toContain("Queued (1)");
      expect(snap.screenTail).not.toContain("\x1b[32m");
      expect(snap.cols).toBe(120);
      expect(snap.rows).toBe(40);
    }

    // Operator-clicked redraw + Enter nudge operate on the existing attachment without re-attaching.
    expect(await redrawAttachedTerminal("s_scout", { sendCtrlL: true })).toBe(true);
    expect(await sendAttachedTerminalKey("s_scout", "\r")).toBe(true);
    expect(invoke).toHaveBeenCalledWith("terminal_resize", { attachId: "att_1", cols: 119, rows: 40 });
    expect(invoke).toHaveBeenCalledWith("terminal_resize", { attachId: "att_1", cols: 120, rows: 40 });
    expect(invoke).toHaveBeenCalledWith("terminal_input", { attachId: "att_1", data: btoa("\x0c") });
    expect(invoke).toHaveBeenCalledWith("terminal_input", { attachId: "att_1", data: btoa("\r") });

    // Closing detaches cleanly and restores { attached: false }.
    conn.close();
    expect(readAttachedTerminalScreenSnapshot("s_scout")).toEqual({ attached: false });
    expect(stripAnsiForScreenTail("\x1b]0;Title\x07\x1b[1mHello\x1b[0m")).toBe("Hello");
  });

  it("6. WedgeCheckStrip renders plain facts without 'Wedged' badge on plain_fact, renders 'Wedged' on confirmed_wedged, and never auto-runs fixes", async () => {
    const onOpenTerminal = vi.fn();
    const onRedraw = vi.fn(async () => {});
    const onResume = vi.fn(async () => {});

    const plainVerdict = evaluateHarnessWedgeCheck(
      baseEvidence({ harness: "claude", lastActivityAtMs: NOW_MS - 480_000 }),
    );
    const view = render(
      <WedgeCheckStrip
        verdict={plainVerdict}
        handlers={{ open_terminal: onOpenTerminal, redraw: onRedraw, resume: onResume }}
      />,
    );
    expect(screen.getByTestId("wedge-check-strip").getAttribute("data-verdict")).toBe("plain_fact");
    expect(screen.queryByTestId("wedge-check-badge")).toBeNull();
    expect(screen.getByTestId("wedge-check-strip").textContent).toContain("No output for 8 min");
    expect(onOpenTerminal).not.toHaveBeenCalled();
    expect(onRedraw).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();

    // Confirmed wedged verdict shows explicit "Wedged" badge + tailored actions, firing ONLY on click.
    const wedgedVerdict = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "agy",
        presence: "online",
        lastActivityAtMs: NOW_MS - 180_000,
        pendingQueueCount: 1,
        oldestPendingQueueAgeSecs: 90,
        terminal: {
          attached: true,
          attachId: "att_agy",
          screenTail: "Queued (1) · Press Enter to send",
          lastOutputAtMs: NOW_MS - 180_000,
          deliveryHeld: true,
          cols: 120,
          rows: 40,
          exited: false,
        },
      }),
    );
    view.rerender(
      <WedgeCheckStrip
        verdict={wedgedVerdict}
        handlers={{ open_terminal: onOpenTerminal, redraw: onRedraw, resume: onResume }}
      />,
    );
    expect(screen.getByTestId("wedge-check-strip").getAttribute("data-verdict")).toBe("confirmed_wedged");
    expect(screen.getByTestId("wedge-check-badge").textContent).toBe("Wedged");
    expect(onRedraw).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Redraw" }));
    });
    expect(onRedraw).toHaveBeenCalledTimes(1);
    expect(onResume).not.toHaveBeenCalled();
  });

  it("7. Live evidence projector ignores daemon lastHeartbeat (uses real stream/delivery/startedAt), wires backgroundTasks, clears nativeQueued on deliveryEvents, and guards unknown harness", () => {
    // 7a. Fresh daemon lastHeartbeat (5s ago) MUST NOT mask 7 minutes of real silence!
    const evidenceSilent = buildSessionWedgeEvidence({
      sessionId: "s_claude_live",
      laneMember: { agent: "claude", presence: "busy", backgroundTasks: 0 },
      runtime: {
        harness: "claude",
        transport: "pty",
        presence: "busy",
        active: true,
        startedAt: NOW_MS - 1_000_000,
        lastHeartbeat: NOW_MS - 5_000, // refreshed by daemon heartbeat keeper 5s ago
      },
      streamSnapshot: {
        rows: new Map([
          ["r1", { id: "r1", kind: "text", body: "working", when: NOW_MS - 420_000 } as never],
        ]),
        queueCommands: new Map(),
        deliveryEvents: new Map(),
      },
      liveSubagentsCount: 0,
      pendingHitlCount: 0,
      terminalSnapshot: NOT_ATTACHED,
      nowMs: NOW_MS,
    });
    expect(evidenceSilent).not.toBeNull();
    expect(evidenceSilent?.lastActivityAtMs).toBe(NOW_MS - 420_000);
    const silentVerdict = evaluateHarnessWedgeCheck(evidenceSilent!);
    expect(silentVerdict.kind).toBe("plain_fact");
    if (silentVerdict.kind === "plain_fact") {
      expect(silentVerdict.headline).toContain("No output for 7 min");
    }

    // 7b. Background tasks running (laneMember.backgroundTasks > 0) keeps verdict active!
    const evidenceBg = buildSessionWedgeEvidence({
      sessionId: "s_claude_live",
      laneMember: { agent: "claude", presence: "busy", backgroundTasks: 2 },
      runtime: {
        harness: "claude",
        transport: "pty",
        presence: "busy",
        active: true,
        startedAt: NOW_MS - 1_000_000,
        lastHeartbeat: NOW_MS - 5_000,
      },
      streamSnapshot: {
        rows: new Map([
          ["r1", { id: "r1", kind: "text", body: "bg task", when: NOW_MS - 420_000 } as never],
        ]),
        queueCommands: new Map(),
        deliveryEvents: new Map(),
      },
      liveSubagentsCount: 0,
      pendingHitlCount: 0,
      terminalSnapshot: NOT_ATTACHED,
      nowMs: NOW_MS,
    });
    expect(evidenceBg?.backgroundTaskRunning).toBe(true);
    expect(evaluateHarnessWedgeCheck(evidenceBg!)).toEqual({ kind: "active" });

    // 7c. Empty/unloaded harness returns null (never defaults to pi / "approvals not observable").
    expect(
      buildSessionWedgeEvidence({
        sessionId: "s_unloaded",
        laneMember: { agent: "", presence: "busy" },
        runtime: null,
        streamSnapshot: {
          rows: new Map(),
          queueCommands: new Map(),
          deliveryEvents: new Map(),
        },
        liveSubagentsCount: 0,
        pendingHitlCount: 0,
        terminalSnapshot: NOT_ATTACHED,
        nowMs: NOW_MS,
      }),
    ).toBeNull();

    // 7d. Confirmed delivery event clears nativeQueued from pendingQueueCount.
    const cmdMap = new Map([
      [
        "cmd_1",
        {
          commandId: "cmd_1",
          clientMessageId: "cm_native_1",
          text: "hello",
          state: "completed",
          nativeQueued: true,
          createdAt: NOW_MS - 120_000,
        } as never,
      ],
    ]);
    const beforeConfirm = buildSessionWedgeEvidence({
      sessionId: "s_agy_q",
      laneMember: { agent: "agy", presence: "online" },
      runtime: { harness: "agy", transport: "pty", presence: "online", active: true, startedAt: NOW_MS - 500_000 },
      streamSnapshot: { rows: new Map(), queueCommands: cmdMap, deliveryEvents: new Map() },
      liveSubagentsCount: 0,
      pendingHitlCount: 0,
      terminalSnapshot: NOT_ATTACHED,
      nowMs: NOW_MS,
    });
    expect(beforeConfirm?.pendingQueueCount).toBe(1);

    const afterConfirm = buildSessionWedgeEvidence({
      sessionId: "s_agy_q",
      laneMember: { agent: "agy", presence: "online" },
      runtime: { harness: "agy", transport: "pty", presence: "online", active: true, startedAt: NOW_MS - 500_000 },
      streamSnapshot: {
        rows: new Map(),
        queueCommands: cmdMap,
        deliveryEvents: new Map([
          [
            "cm_native_1",
            {
              clientMessageId: "cm_native_1",
              state: "sent",
              confirmed: true,
              confirmedBy: "transcript",
              ts: NOW_MS - 10_000,
            } as never,
          ],
        ]),
      },
      liveSubagentsCount: 0,
      pendingHitlCount: 0,
      terminalSnapshot: NOT_ATTACHED,
      nowMs: NOW_MS,
    });
    expect(afterConfirm?.pendingQueueCount).toBe(0);
  });

  it("8. AgyTuiWedgeChecker NEVER confirms wedged on an empty/unread screen immediately after attach", () => {
    const emptyAfterAttach = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "agy",
        transport: "pty",
        presence: "online",
        lastActivityAtMs: NOW_MS - 180_000,
        pendingQueueCount: 2,
        oldestPendingQueueAgeSecs: 120,
        terminal: {
          attached: true,
          attachId: "att_just_connected",
          screenTail: "",
          lastOutputAtMs: null,
          deliveryHeld: false,
          cols: 120,
          rows: 40,
          exited: false,
        },
      }),
    );
    expect(emptyAfterAttach.kind).toBe("plain_fact");
    if (emptyAfterAttach.kind === "plain_fact") {
      expect(emptyAfterAttach.facts).toContain("terminal: attached (awaiting output)");
      expect(emptyAfterAttach.headline.toLowerCase()).not.toContain("wedged");
    }
  });

  it("9. healthy live agent.doctor suppresses false 'No output for 84h' and stale client 'queued: 3' on an agy ACP agent", () => {
    expect(resolveWedgeHarnessKind("agy", "acp")).toBe("agy_acp");
    const healthyDoctor: AgentDoctorSnapshot = {
      sessionId: "s_runner",
      agentId: "a_runner",
      name: "runner",
      harness: "agy",
      transport: "acp",
      healthy: true,
      registryActive: true,
      registryPresence: "busy",
      observedPidAlive: true,
      backendBound: true,
      acpLive: true,
      acpPhase: "Ready",
      activeTurn: true,
      inputHealth: "healthy",
      promptReadiness: "ready",
      promptReady: true,
      quotaExhausted: false,
      pendingDeliveries: 0,
      injectingDeliveries: 0,
      deliveryStalled: false,
      discrepancies: [],
    };
    const staleCommands = new Map([
      ["c1", { commandId: "c1", state: "queued", createdAt: NOW_MS - 300_000 } as never],
      ["c2", { commandId: "c2", state: "queued", createdAt: NOW_MS - 240_000 } as never],
      ["c3", { commandId: "c3", state: "queued", createdAt: NOW_MS - 180_000 } as never],
    ]);
    const evidence = buildSessionWedgeEvidence({
      sessionId: "s_runner",
      laneMember: { agent: "agy", presence: "busy", backgroundTasks: 0 },
      runtime: {
        harness: "agy",
        transport: "acp",
        presence: "busy",
        active: true,
        startedAt: NOW_MS - 84 * 3600 * 1000, // 84 hours ago!
      },
      streamSnapshot: {
        rows: new Map(),
        queueCommands: staleCommands,
        deliveryEvents: new Map(),
      },
      liveSubagentsCount: 0,
      pendingHitlCount: 0,
      terminalSnapshot: NOT_ATTACHED,
      nowMs: NOW_MS,
      doctor: healthyDoctor,
    });
    expect(evidence).not.toBeNull();
    expect(evaluateHarnessWedgeCheck(evidence!)).toEqual({ kind: "active" });
  });

  it("10. unhealthy live agent.doctor maps real discrepancies accurately (and never uses stale client queue or PTY terminal actions for agy ACP)", () => {
    const stalledDoctor: AgentDoctorSnapshot = {
      sessionId: "s_runner",
      harness: "agy",
      transport: "acp",
      healthy: false,
      registryActive: true,
      registryPresence: "busy",
      observedPidAlive: true,
      acpLive: true,
      acpPhase: "Ready",
      activeTurn: false,
      inputHealth: "healthy",
      promptReadiness: "ready",
      promptReady: true,
      pendingDeliveries: 2,
      injectingDeliveries: 0,
      oldestPendingAgeMs: 95_000,
      deliveryStalled: true,
      discrepancies: ["delivery_stalled"],
    };
    const stalled = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "agy",
        transport: "acp",
        lastActivityAtMs: NOW_MS - 84 * 3600 * 1000,
        pendingQueueCount: 99, // stale client count must be overridden by doctor's live 2!
        doctor: stalledDoctor,
      }),
    );
    expect(stalled.kind).toBe("confirmed_wedged");
    if (stalled.kind === "confirmed_wedged") {
      expect(stalled.harnessKind).toBe("agy_acp");
      expect(stalled.reason).toContain("Message delivery stalled (2 queued)");
      expect(stalled.facts).toContain("queued: 2 (oldest 1 min)");
      expect(stalled.facts).toContain("transport: headless ACP");
      expect(stalled.facts).not.toContain("terminal: not attached");
      expect(stalled.facts.join(" ")).not.toContain("84h");
      expect(stalled.actions.map((a) => a.id)).toEqual(["reconcile_queue", "interrupt", "resume"]);
    }

    // Unknown prompt readiness stays plain_fact (never over-claims Wedged).
    const unknownPrompt = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "agy",
        transport: "acp",
        doctor: {
          ...stalledDoctor,
          pendingDeliveries: 0,
          deliveryStalled: false,
          promptReady: false,
          promptReadiness: "unknown:screen_unreadable",
          discrepancies: ["prompt_readiness_unknown:screen_unreadable"],
        },
      }),
    );
    expect(unknownPrompt.kind).toBe("plain_fact");
    if (unknownPrompt.kind === "plain_fact") {
      expect(unknownPrompt.facts).toContain("doctor: prompt_readiness_unknown:screen_unreadable");
    }

    // Dead ACP backend confirms wedged with Resume action.
    const deadAcp = evaluateHarnessWedgeCheck(
      baseEvidence({
        harness: "agy",
        transport: "acp",
        doctor: {
          ...stalledDoctor,
          observedPidAlive: false,
          acpLive: false,
          inputHealth: "dead",
          pendingDeliveries: 0,
          deliveryStalled: false,
          discrepancies: ["active_with_dead_backend"],
        },
      }),
    );
    expect(deadAcp.kind).toBe("confirmed_wedged");
    if (deadAcp.kind === "confirmed_wedged") {
      expect(deadAcp.actions.map((a) => a.id)).toEqual(["resume"]);
    }
  });

  it("11. modelReport telemetry observedAt counts as real activity when doctor is unavailable (remote agent), while lastHeartbeat stays ignored", () => {
    const withFreshTelemetry = buildSessionWedgeEvidence({
      sessionId: "s_remote_runner",
      laneMember: { agent: "agy", presence: "busy", backgroundTasks: 0 },
      runtime: {
        harness: "agy",
        transport: "acp",
        presence: "busy",
        active: true,
        startedAt: NOW_MS - 84 * 3600 * 1000,
        lastHeartbeat: NOW_MS - 5_000,
        modelReport: {
          telemetry: {
            context: {
              observation: {
                metadata: { observedAt: NOW_MS - 10_000 },
              },
            },
          },
        },
      },
      streamSnapshot: { rows: new Map(), queueCommands: new Map(), deliveryEvents: new Map() },
      liveSubagentsCount: 0,
      pendingHitlCount: 0,
      terminalSnapshot: NOT_ATTACHED,
      nowMs: NOW_MS,
      doctor: null,
    });
    expect(withFreshTelemetry?.lastActivityAtMs).toBe(NOW_MS - 10_000);
    expect(evaluateHarnessWedgeCheck(withFreshTelemetry!)).toEqual({ kind: "active" });
  });

  it("12. SessionWedgeCheckBand queries agent_doctor event-driven (zero polling), suppresses false banner while healthy, and surfaces live doctor faults", async () => {
    let doctorResponse: Record<string, unknown> = {
      available: true,
      checkedAtMs: NOW_MS,
      healthy: true,
      agent: {
        sessionId: "s_runner_live",
        agentId: "a_runner",
        name: "runner",
        harness: "agy",
        transport: "acp",
        healthy: true,
        registryActive: true,
        registryPresence: "busy",
        observedPidAlive: true,
        backendBound: true,
        acpLive: true,
        acpPhase: "Ready",
        activeTurn: true,
        inputHealth: "healthy",
        promptReadiness: "ready",
        promptReady: true,
        pendingDeliveries: 0,
        injectingDeliveries: 0,
        deliveryStalled: false,
        discrepancies: [],
      },
    };
    const invoke = vi.fn(async (verb: string) => {
      if (verb === "agent_doctor") return doctorResponse;
      return { ok: true };
    });
    const fakeUi = {
      ctx: { backend: { invoke } },
      refreshQueueProjection: vi.fn(async () => {}),
      createSessionMessageId: () => "cm_1",
      interruptSession: vi.fn(async () => {}),
      runAgentLifecycleAction: vi.fn(async () => {}),
    } as never;

    const staleStream = {
      rows: new Map(),
      queueCommands: new Map([
        ["q1", { commandId: "q1", state: "queued", createdAt: NOW_MS - 400_000 } as never],
      ]),
      deliveryEvents: new Map(),
      turnActive: true,
    } as never;

    const view = render(
      <SessionWedgeCheckBand
        ui={fakeUi}
        target="runner"
        sessionAuthority={{
          agentId: "a_runner",
          sessionId: "s_runner_live",
          gatewayUrl: "http://127.0.0.1:4100",
        }}
        laneMember={{
          agentId: "a_runner",
          name: "runner",
          sessionId: "s_runner_live",
          agent: "agy",
          presence: "busy",
        } as never}
        runtime={{
          harness: "agy",
          transport: "acp",
          presence: "busy",
          active: true,
          startedAt: NOW_MS - 84 * 3600 * 1000,
        }}
        streamSnapshot={staleStream}
        liveSubagentsCount={0}
        pendingHitlCount={0}
        active={true}
      />,
    );

    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      "agent_doctor",
      { sessionId: "s_runner_live", agentId: "a_runner", expectedGatewayUrl: "http://127.0.0.1:4100" },
      { read: true },
    );
    // Zero false "No output for 84h" banner while healthy!
    expect(screen.queryByTestId("wedge-check-strip")).toBeNull();

    // When a pushed runtime state change lands and doctor reports an actual fault, banner appears with live truth.
    doctorResponse = {
      available: true,
      checkedAtMs: NOW_MS + 5_000,
      healthy: false,
      agent: {
        sessionId: "s_runner_live",
        agentId: "a_runner",
        name: "runner",
        harness: "agy",
        transport: "acp",
        healthy: false,
        registryActive: true,
        registryPresence: "not_responding",
        observedPidAlive: true,
        acpLive: true,
        acpPhase: "Ready",
        activeTurn: false,
        inputHealth: "unresponsive:socket_closed",
        promptReadiness: "not_ready:socket_closed",
        promptReady: false,
        pendingDeliveries: 1,
        injectingDeliveries: 0,
        oldestPendingAgeMs: 75_000,
        deliveryStalled: true,
        discrepancies: ["input_unresponsive:socket_closed", "delivery_stalled"],
      },
    };
    view.rerender(
      <SessionWedgeCheckBand
        ui={fakeUi}
        target="runner"
        sessionAuthority={{
          agentId: "a_runner",
          sessionId: "s_runner_live",
          gatewayUrl: "http://127.0.0.1:4100",
        }}
        laneMember={{
          agentId: "a_runner",
          name: "runner",
          sessionId: "s_runner_live",
          agent: "agy",
          presence: "not_responding",
        } as never}
        runtime={{
          harness: "agy",
          transport: "acp",
          presence: "not_responding",
          active: true,
          startedAt: NOW_MS - 84 * 3600 * 1000,
        }}
        streamSnapshot={staleStream}
        liveSubagentsCount={0}
        pendingHitlCount={0}
        active={true}
      />,
    );

    await waitFor(() => expect(screen.getByTestId("wedge-check-strip")).toBeTruthy());
    expect(screen.getByTestId("wedge-check-strip").getAttribute("data-verdict")).toBe("confirmed_wedged");
    expect(screen.getByTestId("wedge-check-strip").textContent).toContain("Message delivery stalled (1 queued)");
    expect(screen.getByTestId("wedge-check-strip").textContent).not.toContain("84h");
  });
});
