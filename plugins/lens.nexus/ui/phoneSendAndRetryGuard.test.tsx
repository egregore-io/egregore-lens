// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { SessionOutgoingRows } from "./sessionOutgoing";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";
import type { PluginContext } from "./plugin-api";
import type { NexusConversationRow } from "./chatContract";

const GW = "http://127.0.0.1:4100";
const AUTHORITY: NexusSessionLaneAuthority = {
  gatewayUrl: GW,
  agentId: "a_planner",
  sessionId: "s_planner",
};

async function makeRuntime(
  invokeImpl: (verb: string, args?: Record<string, unknown>) => unknown | Promise<unknown>,
) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "status") {
      return {
        connected: true,
        gatewayUrl: GW,
        writeAuthenticated: true,
        recordingMode: "gateway",
        sourceGeneration: "gen-phone-send",
      };
    }
    if (verb === "members") {
      return {
        members: [
          {
            name: "planner",
            agentId: "a_planner",
            sessionId: "s_planner",
            presence: "online",
            kind: "agent",
          },
        ],
      };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "runtimes") return { runtimes: [] };
    if (verb === "commands") return { commands: [] };
    return invokeImpl(verb, args);
  });
  const storageMap = new Map<string, unknown>();
  const ctx = {
    pluginId: "lens.nexus",
    storage: {
      get: vi.fn((key: string, fallback?: unknown) =>
        storageMap.has(key) ? storageMap.get(key) : (fallback ?? null),
      ),
      set: vi.fn((key: string, value: unknown) => {
        storageMap.set(key, value);
      }),
    },
    events: {
      on: vi.fn((event: string, cb: (payload: unknown) => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(cb);
        listeners.set(event, set);
        return () => set.delete(cb);
      }),
    },
    backend: {
      invoke,
      subscribe: vi.fn((event: string, cb: (payload: unknown) => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(cb);
        listeners.set(event, set);
        return () => set.delete(cb);
      }),
    },
    lanes: {
      subscribe: vi.fn(async () => ({ close: () => undefined })),
    },
    fail: vi.fn(),
    log: vi.fn(),
  } as unknown as PluginContext;
  const ui = new NexusUi(ctx);
  await ui.store.refresh();
  return {
    ui,
    invoke,
    emit(event: string, payload: unknown) {
      for (const cb of listeners.get(event) ?? []) cb(payload);
    },
  };
}

describe("independent phone send and idempotent pre-retry delivery guard", () => {
  it("sends from phone independently while desktop is on another page, minimized, or locked", async () => {
    const promptCalls: Array<Record<string, unknown>> = [];
    // Simulate a desktop host whose document is hidden/minimized/locked and on another page
    // (zero desktop sessionObserverRefs for planner).
    const hiddenSpy = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      const desktop = await makeRuntime((verb) => {
        if (verb === "observe_park" || verb === "observe_stop") return { ok: true };
        return {};
      });
      const phone = await makeRuntime((verb, args) => {
        if (verb === "prompt") {
          promptCalls.push(args ?? {});
          return {
            disposition: "acknowledged",
            sessionId: "s_planner",
            clientMessageId: args?.clientMessageId,
            receipt: {
              commandId: "cmd-phone-1",
              clientMessageId: args?.clientMessageId,
              sessionId: "s_planner",
              state: "queued",
              revision: 1,
              seq: 1,
            },
          };
        }
        return {};
      });

      // Desktop mounts then leaves planner (switching to Nexus plugin page), firing observe_park.
      const desktopRelease = desktop.ui.retainSessionObserver("planner", "s_planner", AUTHORITY);
      desktopRelease();
      await Promise.resolve();

      // Phone sends while desktop is hidden and NOT viewing planner.
      const cid = "lens:nexus:planner:phone-indep-1";
      await phone.ui.send("session", "planner", "hello while desktop is minimized", {
        clientMessageId: cid,
        sessionAuthority: AUTHORITY,
      });

      expect(promptCalls).toHaveLength(1);
      expect(promptCalls[0]?.clientMessageId).toBe(cid);
      expect(promptCalls[0]?.message).toBe("hello while desktop is minimized");

      // Live delivery confirmation and assistant reply arrive on phone without desktop opening planner.
      const laneKey = phone.ui.sessionLaneKey("planner", AUTHORITY);
      phone.ui.sessionStream.apply({
        session: "planner",
        laneKey,
        runtimeSessionId: "s_planner",
        op: "delivery_status",
        delivery: {
          kind: "input_seen",
          tier: "proxy",
          ts: 1_700_000_010_000,
          clientMessageId: cid,
          sessionId: "s_planner",
          state: "sent",
          confirmed: true,
          confirmedBy: "proxy",
          proxyRouted: true,
          nativePosition: { index: 12, tsMs: 1_700_000_010_000 },
        },
      });
      phone.ui.sessionStream.apply({
        session: "planner",
        laneKey,
        runtimeSessionId: "s_planner",
        op: "upsert",
        row: {
          id: "reply-1",
          role: "agent",
          text: "Received immediately on desktop-hidden host",
          when: 1_700_000_011_000,
          settled: true,
        },
      });
      phone.ui.sessionOutgoing.observe(phone.ui.sessionStream);

      const rows = phone.ui.sessionOutgoing.project(
        laneKey,
        phone.ui.sessionConversationRows("planner", "Supervisor", AUTHORITY),
        "Supervisor",
      );
      const sentRow = rows.find((r) => r.clientMessageId === cid);
      const replyRow = rows.find((r) => r.body === "Received immediately on desktop-hidden host");
      expect(sentRow?.outgoingStatus).toBe("sent");
      expect(sentRow?.outgoingTier).toBe("proxy");
      expect(replyRow).toBeTruthy();

      desktop.ui.dispose();
      phone.ui.dispose();
    } finally {
      hiddenSpy.mockRestore();
    }
  });

  it("retry guard repairs a delivered-in-PACT message shown as failed without resending", async () => {
    const cid = "lens:nexus:planner:mxsel1fq:already-in-pact";
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ui } = await makeRuntime((verb, args) => {
      if (verb === "prompt") {
        promptCalls.push(args ?? {});
        return { disposition: "acknowledged", sessionId: "s_planner", clientMessageId: args?.clientMessageId };
      }
      if (verb === "queue_snapshot") return { commands: [] };
      if (verb === "observe_tail") return { events: [], deliveryEvents: [] };
      if (verb === "session_transcript") {
        return {
          events: [
            {
              id: "pact-row-42",
              messageId: "pact-row-42",
              role: "operator",
              text: "delivered earlier while observer was dead",
              when: 1_700_000_020_000,
              source: "pact",
              settled: true,
              evidence: {
                binding: { sessionId: "s_planner" },
                nativeVersion: { fileIdentity: "pact:s_planner", revision: 42 },
                entry: {
                  revision: 42,
                  ordinal: 0,
                  created_at_ms: 1_700_000_020_000,
                  record: {
                    schema: "nexus.recording.hook.v1",
                    payload: {
                      event: {
                        document: {
                          kind: "user_input",
                          data: {
                            clientMessageId: cid,
                            text: "delivered earlier while observer was dead",
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          ],
        };
      }
      return {};
    });

    const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
    ui.beginSessionOutgoing("planner", "delivered earlier while observer was dead", cid, AUTHORITY);
    // Simulate the 30s settle timeout marking an already-delivered message as failed/unsent.
    ui.sessionOutgoing.refuse(laneKey, cid, "Not recorded in agent context after 30s", true);

    const beforeRows = ui.sessionOutgoing.project(
      laneKey,
      ui.sessionConversationRows("planner", "Supervisor", AUTHORITY),
      "Supervisor",
    );
    const failedRow = beforeRows.find((r) => r.clientMessageId === cid);
    expect(failedRow?.outgoingStatus).toBe("failed");
    expect(failedRow?.outgoingRetryable).toBe(true);

    // User taps Retry -> pre-retry guard sees the message in PACT, performs ZERO resends,
    // and repairs the display status to in_context.
    await ui.retrySessionOutgoing("planner", failedRow!.key, AUTHORITY);

    expect(promptCalls).toHaveLength(0);
    const afterRows = ui.sessionOutgoing.project(
      laneKey,
      ui.sessionConversationRows("planner", "Supervisor", AUTHORITY),
      "Supervisor",
    );
    const repaired = afterRows.find((r) => r.clientMessageId === cid);
    expect(repaired?.outgoingStatus).toBe("in_context");
    expect(repaired?.outgoingTier).toBe("pact");
    expect(repaired?.outgoingRetryable).toBe(false);
    expect(repaired?.outgoingReason).toBeUndefined();
    ui.dispose();
  });

  it("retry guard repairs a message confirmed in Nexus delivery status without resending and preserves orderKey", async () => {
    const cid = "lens:nexus:planner:already-confirmed-proxy";
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ui } = await makeRuntime((verb, args) => {
      if (verb === "prompt") {
        promptCalls.push(args ?? {});
        return { disposition: "acknowledged", sessionId: "s_planner", clientMessageId: args?.clientMessageId };
      }
      if (verb === "queue_snapshot") return { commands: [] };
      if (verb === "observe_tail") {
        return {
          events: [],
          deliveryEvents: [
            {
              clientMessageId: cid,
              sessionId: "s_planner",
              state: "sent",
              confirmed: true,
              confirmedBy: "proxy",
              proxyRouted: true,
              provider: "anthropic",
              nativePosition: { index: 5, tsMs: 1_700_000_030_000 },
            },
          ],
        };
      }
      if (verb === "session_transcript") return { events: [] };
      return {};
    });

    const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
    ui.beginSessionOutgoing("planner", "already reached model via proxy", cid, AUTHORITY);
    ui.sessionOutgoing.refuse(laneKey, cid, "Not recorded in agent context after 30s", true);

    const rowKey = `outgoing:${cid}`;
    await ui.retrySessionOutgoing("planner", rowKey, AUTHORITY);

    expect(promptCalls).toHaveLength(0);
    const rows = ui.sessionOutgoing.project(
      laneKey,
      ui.sessionConversationRows("planner", "Supervisor", AUTHORITY),
      "Supervisor",
    );
    const repaired = rows.find((r) => r.clientMessageId === cid);
    expect(repaired?.outgoingStatus).toBe("sent");
    expect(repaired?.outgoingTier).toBe("proxy");
    expect(repaired?.order).toEqual({ kind: "proxy", index: 5, tsMs: 1_700_000_030_000 });
    expect(repaired?.outgoingRetryable).toBe(false);
    ui.dispose();
  });

  it("retries a genuinely undelivered post-capture failure with a fresh clientMessageId so it never deadlocks against SubmissionJournal", async () => {
    const cid = "lens:nexus:planner:genuinely-unsent-1";
    const capturedIds = new Set<string>([cid]);
    const dispatchedIds: string[] = [];
    const { ui } = await makeRuntime((verb, args) => {
      if (verb === "prompt") {
        const incomingId = String(args?.clientMessageId ?? "");
        // Simulate backend SubmissionJournal suppressing duplicate IDs and admitting fresh ones.
        if (capturedIds.has(incomingId)) {
          return {
            disposition: "ack_pending_uncertain",
            sessionId: "s_planner",
            clientMessageId: incomingId,
          };
        }
        capturedIds.add(incomingId);
        dispatchedIds.push(incomingId);
        return {
          disposition: "acknowledged",
          sessionId: "s_planner",
          clientMessageId: incomingId,
          receipt: {
            commandId: "cmd-retry-1",
            clientMessageId: incomingId,
            sessionId: "s_planner",
            state: "queued",
            revision: 1,
            seq: 1,
          },
        };
      }
      if (verb === "queue_snapshot") return { commands: [] };
      if (verb === "observe_tail") return { events: [], deliveryEvents: [] };
      if (verb === "session_transcript") return { events: [] };
      return {};
    });

    const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
    ui.beginSessionOutgoing("planner", "post-capture failure", cid, AUTHORITY);
    ui.sessionOutgoing.refuse(laneKey, cid, "Upstream delivery failed", true);

    await ui.retrySessionOutgoing("planner", `outgoing:${cid}`, AUTHORITY);

    expect(dispatchedIds).toHaveLength(1);
    expect(dispatchedIds[0]).not.toBe(cid);
    ui.dispose();
  });

  it("does not falsely mark an HTTP 429/500 failure as sent when queue state is completed; dispatches one genuine retry", async () => {
    const cid = "lens:nexus:planner:proxy-429-fail";
    const promptClientIds: string[] = [];
    const { ui } = await makeRuntime((verb, args) => {
      if (verb === "prompt") {
        promptClientIds.push(String(args?.clientMessageId ?? ""));
        return {
          disposition: "acknowledged",
          sessionId: "s_planner",
          clientMessageId: args?.clientMessageId,
          receipt: {
            commandId: "cmd-retry-429",
            clientMessageId: args?.clientMessageId,
            sessionId: "s_planner",
            state: "queued",
            revision: 2,
            seq: 2,
          },
        };
      }
      if (verb === "queue_snapshot") {
        return {
          commands: [
            {
              commandId: "cmd-orig-429",
              clientMessageId: cid,
              sessionId: "s_planner",
              text: "hit rate limit",
              state: "completed",
            },
          ],
        };
      }
      if (verb === "observe_tail") {
        return {
          events: [],
          deliveryEvents: [
            {
              kind: "proxy_error",
              tier: "proxy",
              ts: 1_700_000_050_000,
              clientMessageId: cid,
              sessionId: "s_planner",
              state: "failed",
              status: 429,
              reason: "HTTP 429 Too Many Requests",
            },
          ],
        };
      }
      if (verb === "session_transcript") return { events: [] };
      return {};
    });

    const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
    ui.beginSessionOutgoing("planner", "hit rate limit", cid, AUTHORITY);
    ui.sessionStream.apply({
      session: "planner",
      laneKey,
      runtimeSessionId: "s_planner",
      op: "command_receipt",
      command: {
        commandId: "cmd-orig-429",
        clientMessageId: cid,
        sessionId: "s_planner",
        text: "hit rate limit",
        state: "completed",
        createdAt: 1_700_000_049_000,
        correlationOwned: true,
      },
    });
    ui.sessionStream.apply({
      session: "planner",
      laneKey,
      runtimeSessionId: "s_planner",
      op: "delivery_status",
      delivery: {
        kind: "proxy_error",
        tier: "proxy",
        ts: 1_700_000_050_000,
        clientMessageId: cid,
        sessionId: "s_planner",
        state: "failed",
        status: 429,
        reason: "HTTP 429 Too Many Requests",
      },
    });
    ui.sessionOutgoing.observe(ui.sessionStream);

    await ui.retrySessionOutgoing("planner", `outgoing:${cid}`, AUTHORITY);

    expect(promptClientIds).toHaveLength(1);
    expect(promptClientIds[0]).not.toBe(cid);
    ui.dispose();
  });

  it.each([
    ["sends it under the same ID, and says it is on its way", { state: "queued" }, "saving", undefined],
    ["says that nobody knows when Nexus had it before", { state: "completed" }, "unconfirmed", "It is not known whether this message arrived"],
    ["says that nobody knows when no answer comes", null, "unconfirmed", "It is not known whether this message arrived"],
    ["says that it was not sent when Nexus says so", { state: "failed" }, "failed", "Nexus did not send this message"],
  ])("a retry of a message without a record in time %s", async (_name, answer, status, reason) => {
    vi.useFakeTimers();
    const cid = "lens:nexus:planner:no-record";
    const prompts: Array<Record<string, unknown>> = [];
    let pactChecked = 0;
    const { ui } = await makeRuntime((verb, args) => {
      if (verb === "prompt") {
        prompts.push(args ?? {});
        return answer
          ? { disposition: "acknowledged", sourceGeneration: "gen-phone-send", sessionId: "s_planner", clientMessageId: args?.clientMessageId, receipt: {
            commandId: "cmd-1", clientMessageId: args?.clientMessageId, sessionId: "s_planner", revision: 3, seq: 3, ...answer } }
          : { disposition: "ack_pending_uncertain", sessionId: "s_planner", clientMessageId: args?.clientMessageId };
      }
      if (verb === "queue_snapshot") return { commands: [] };
      if (verb === "observe_tail") return { events: [], deliveryEvents: [] };
      if (verb === "session_transcript") { pactChecked += 1; return { events: [] }; }
      return {};
    });
    try {
      const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
      const row = () => ui.sessionOutgoing.project(laneKey, [], "Supervisor")[0];
      ui.beginSessionOutgoing("planner", "no record", cid, AUTHORITY);
      ui.sessionOutgoing.confirmTier(laneKey, cid, "hook");
      vi.advanceTimersByTime(31_000);
      expect(row()?.outgoingStatus).toBe("failed");
      await ui.retrySessionOutgoing("planner", `outgoing:${cid}`, AUTHORITY);
      expect(pactChecked).toBe(1);
      expect(prompts.map((sent) => [sent.clientMessageId, sent.retry])).toEqual([[cid, true]]);
      // A message on its way stands above the message box, not in the chat.
      expect(row()?.outgoingStatus ?? "saving").toBe(status);
      expect(row()?.outgoingReason).toBe(reason);
      if (status !== "unconfirmed") return;
      // Nobody may send it again while nobody knows.
      expect(row()?.outgoingRetryable).toBeFalsy();
      await expect(ui.retrySessionOutgoing("planner", `outgoing:${cid}`, AUTHORITY)).rejects.toThrow("can no longer be retried");
      expect(prompts).toHaveLength(1);
    } finally {
      ui.dispose();
      vi.useRealTimers();
    }
  });

  it("sends one message when the check before a retry fails and the record of the first send comes late", async () => {
    vi.useFakeTimers();
    const cid = "lens:nexus:planner:late-record";
    // Nexus keeps one command for each ID, however often it is sent.
    const commands = new Set<string>();
    const { ui } = await makeRuntime((verb, args) => {
      if (verb === "prompt") {
        const id = String(args?.clientMessageId);
        const known = commands.has(id);
        commands.add(id);
        return { disposition: "acknowledged", sourceGeneration: "gen-phone-send", sessionId: "s_planner", clientMessageId: id, receipt: {
          commandId: "cmd-1", clientMessageId: id, sessionId: "s_planner", revision: 3, seq: 3, state: known ? "completed" : "queued" } };
      }
      if (verb === "queue_snapshot" || verb === "observe_tail" || verb === "session_transcript") throw new Error("Nexus does not answer");
      return {};
    });
    try {
      const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
      const row = () => ui.sessionOutgoing.project(laneKey, [], "Supervisor")[0];
      commands.add(cid);
      ui.beginSessionOutgoing("planner", "late record", cid, AUTHORITY);
      ui.sessionOutgoing.confirmTier(laneKey, cid, "hook");
      vi.advanceTimersByTime(31_000);
      expect(row()?.outgoingStatus).toBe("failed");
      await ui.retrySessionOutgoing("planner", `outgoing:${cid}`, AUTHORITY);
      expect([...commands]).toEqual([cid]);
      expect(row()?.outgoingStatus).toBe("unconfirmed");
      ui.sessionStream.apply({ session: "planner", laneKey, runtimeSessionId: "s_planner", op: "delivery_status", delivery: {
        kind: "transcript_seen", tier: "transcript", ts: Date.now(), clientMessageId: cid, sessionId: "s_planner",
        state: "sent", confirmed: true, confirmedBy: "transcript" } });
      ui.sessionOutgoing.observe(ui.sessionStream);
      expect(row()?.outgoingStatus).toBe("sent");
      expect(row()?.outgoingRetryable).toBeFalsy();
      expect([...commands]).toEqual([cid]);
    } finally {
      ui.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    ["Lens itself refuses the retry", null],
    ["Nexus refuses the retry before it takes it", (id: string) => ({ disposition: "rejected_before_submission", sessionId: "s_planner", clientMessageId: id, error: "Not now" })],
  ])("keeps the ID of a message that may have arrived when %s", async (_name, refusal) => {
    vi.useFakeTimers();
    const cid = "lens:nexus:planner:refused-retry";
    const sent: string[] = [];
    const { ui } = await makeRuntime((verb, args) => {
      if (verb === "prompt") {
        const id = String(args?.clientMessageId);
        sent.push(id);
        if (refusal && sent.length === 1) return refusal(id);
        return { disposition: "acknowledged", sourceGeneration: "gen-phone-send", sessionId: "s_planner", clientMessageId: id, receipt: {
          commandId: "cmd-1", clientMessageId: id, sessionId: "s_planner", revision: 3, seq: 3, state: "completed" } };
      }
      if (verb === "queue_snapshot") return { commands: [] };
      if (verb === "observe_tail") return { events: [], deliveryEvents: [] };
      if (verb === "session_transcript") return { events: [] };
      return {};
    });
    try {
      const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
      const row = () => ui.sessionOutgoing.project(laneKey, [], "Supervisor")[0];
      const retry = () => ui.retrySessionOutgoing("planner", `outgoing:${cid}`, AUTHORITY).catch(() => undefined);
      ui.beginSessionOutgoing("planner", "refused retry", cid, AUTHORITY);
      ui.sessionOutgoing.confirmTier(laneKey, cid, "hook");
      vi.advanceTimersByTime(31_000);
      if (!refusal) vi.spyOn(ui, "send").mockRejectedValueOnce(new Error("Local check failed"));
      await retry();
      expect(row()?.outgoingStatus).toBe("failed");
      if (row()?.outgoingRetryable) await retry();
      expect(new Set(sent)).toEqual(new Set([cid]));
      ui.sessionStream.apply({ session: "planner", laneKey, runtimeSessionId: "s_planner", op: "delivery_status", delivery: {
        kind: "transcript_seen", tier: "transcript", ts: Date.now(), clientMessageId: cid, sessionId: "s_planner",
        state: "sent", confirmed: true, confirmedBy: "transcript" } });
      ui.sessionOutgoing.observe(ui.sessionStream);
      expect(row()?.outgoingRetryable).toBeFalsy();
      expect(row()?.outgoingStatus).toBe("sent");
    } finally {
      ui.dispose();
      vi.useRealTimers();
    }
  });

  it("sends a message as a new one after a restart, also when it had been sent again under its own ID", async () => {
    const cid = "lens:nexus:planner:restarted";
    const { ui } = await makeRuntime(() => ({}));
    const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
    ui.beginSessionOutgoing("planner", "restarted", cid, AUTHORITY);
    const { rows } = ui.sessionOutgoing as unknown as { rows: Map<string, { row: object }> };
    const { row } = rows.get(`outgoing:${cid}`)!;
    Object.assign(row, { status: "failed", unrecorded: true, retryable: true, restartedFromSessionId: "s_before" });
    const again = vi.spyOn(ui.sessionOutgoing, "retry").mockResolvedValue(undefined);
    await ui.retrySessionOutgoing("planner", `outgoing:${cid}`, AUTHORITY);
    const [lane, , next, send] = again.mock.calls[0]!;
    expect(lane).toBe(laneKey);
    expect(send).toBeUndefined();
    expect(next?.(cid)).not.toBe(cid);
    ui.dispose();
  });

  it("re-arms the PACT settle timer when retry guard repairs a failed row to sent", async () => {
    vi.useFakeTimers();
    try {
      const outgoing = new SessionOutgoingRows({ settleTimeoutMs: 5_000 });
      const retryFn = vi.fn(async () => undefined);
      outgoing.begin("lane-1", {
        clientMessageId: "cm-rearm-1",
        gateway: GW,
        agentId: "a_planner",
        sessionId: "s_planner",
        text: "needs pact settle",
        canonical: [],
        isCurrent: () => true,
        retry: retryFn,
        checkDelivered: async () => ({
          delivered: true,
          status: "sent",
          tier: "proxy",
        }),
      });
      outgoing.refuse("lane-1", "cm-rearm-1", "Not recorded in agent context after 30s", true);

      await outgoing.retry("lane-1", "outgoing:cm-rearm-1");
      expect(retryFn).not.toHaveBeenCalled();
      expect(outgoing.project("lane-1", [], "Supervisor")[0]?.outgoingStatus).toBe("sent");

      // Advance past settle timeout: because armSettleTimer was re-armed, the row does NOT stick in "sent" forever.
      await vi.advanceTimersByTimeAsync(5_100);
      expect(outgoing.project("lane-1", [], "Supervisor")[0]?.outgoingStatus).toBe("failed");
      expect(outgoing.project("lane-1", [], "Supervisor")[0]?.outgoingRetryable).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks duplicate direct/automatic send() calls when clientMessageId is already delivered locally", async () => {
    const cid = "lens:nexus:planner:auto-retry-dedup-1";
    const promptCalls: Array<Record<string, unknown>> = [];
    const { ui } = await makeRuntime((verb, args) => {
      if (verb === "prompt") {
        promptCalls.push(args ?? {});
        return { disposition: "acknowledged", sessionId: "s_planner", clientMessageId: args?.clientMessageId };
      }
      return {};
    });

    const laneKey = ui.sessionLaneKey("planner", AUTHORITY);
    ui.beginSessionOutgoing("planner", "already delivered locally", cid, AUTHORITY);
    ui.sessionOutgoing.refuse(laneKey, cid, "transient timeout", true);
    ui.sessionStream.apply({
      session: "planner",
      laneKey,
      runtimeSessionId: "s_planner",
      op: "delivery_status",
      delivery: {
        kind: "transcript_seen",
        tier: "transcript",
        ts: 1_700_000_040_000,
        clientMessageId: cid,
        sessionId: "s_planner",
        state: "sent",
        confirmed: true,
        confirmedBy: "transcript",
        nativePosition: { index: 8, tsMs: 1_700_000_040_000 },
      },
    });

    // Any automatic/direct send attempt carrying the same clientMessageId must NOT invoke prompt.
    await ui.send("session", "planner", "already delivered locally", {
      clientMessageId: cid,
      sessionAuthority: AUTHORITY,
    });

    expect(promptCalls).toHaveLength(0);
    const rows = ui.sessionOutgoing.project(
      laneKey,
      ui.sessionConversationRows("planner", "Supervisor", AUTHORITY),
      "Supervisor",
    );
    const repaired = rows.find((r) => r.clientMessageId === cid);
    expect(repaired?.outgoingStatus).toBe("sent");
    expect(repaired?.outgoingTier).toBe("transcript");
    ui.dispose();
  });

  it("SessionOutgoingRows.retry preserves exact placement via deliveryOrder when repairing status", async () => {
    const outgoing = new SessionOutgoingRows({ now: () => 2000 });
    const retryFn = vi.fn(async () => undefined);
    outgoing.begin("lane-1", {
      clientMessageId: "cm-order-1",
      gateway: GW,
      agentId: "a_planner",
      sessionId: "s_planner",
      text: "earlier prompt",
      canonical: [],
      isCurrent: () => true,
      retry: retryFn,
      checkDelivered: async (ids) => {
        expect(ids).toEqual(["cm-order-1"]);
        return {
          delivered: true,
          status: "sent",
          tier: "proxy",
          orderKey: { kind: "proxy", index: 1, tsMs: 1000 },
        };
      },
    });
    outgoing.refuse("lane-1", "cm-order-1", "Not recorded in agent context after 30s", true);

    await outgoing.retry("lane-1", "outgoing:cm-order-1");
    expect(retryFn).not.toHaveBeenCalled();

    const canonical: NexusConversationRow[] = [
      {
        key: "r-after",
        author: "planner",
        authorKind: "agent",
        sessionId: "s_planner",
        mine: false,
        body: "later reply",
        when: 1500,
        order: { kind: "proxy", index: 2, tsMs: 1500 },
      },
    ];
    const projected = outgoing.project("lane-1", canonical, "Supervisor");
    expect(projected.map((r) => r.body)).toEqual(["earlier prompt", "later reply"]);
    expect(projected[0]?.outgoingStatus).toBe("sent");
    expect(projected[0]?.outgoingTier).toBe("proxy");
  });
});
