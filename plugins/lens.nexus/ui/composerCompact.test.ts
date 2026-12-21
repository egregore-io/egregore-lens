import { describe, expect, it, vi } from "vitest";
import {
  CompactUncertainError,
  compactLane,
  compactPhase,
  compactSupport,
  parseCompactCommand,
  requestCompact,
} from "./composerCompact";
import type { NexusUi } from "./runtime";

describe("parseCompactCommand", () => {
  it("recognises /compact with and without a note, and nothing else", () => {
    expect(parseCompactCommand("/compact")).toEqual({});
    expect(parseCompactCommand("  /compact  ")).toEqual({});
    expect(parseCompactCommand("/compact keep the API decisions")).toEqual({ note: "keep the API decisions" });
    expect(parseCompactCommand("/compactor")).toBeNull();
    expect(parseCompactCommand("please /compact")).toBeNull();
    expect(parseCompactCommand("/model opus")).toBeNull();
  });
});

describe("compactSupport", () => {
  it("headed Claude takes a note; agy takes a message; Codex and non-headed Claude take neither", () => {
    expect(compactSupport("claude", "pty")).toBe("full");
    expect(compactSupport("claude", "acp")).toBe("no-note");
    expect(compactSupport("codex", "codex-appserver")).toBe("no-note");
    expect(compactSupport("agy", "pty")).toBe("message");
    expect(compactSupport("opencode", "opencode-plugin")).toBe("unsupported");
    expect(compactSupport(undefined)).toBe("unsupported");
  });
});

describe("compactLane", () => {
  const gatewayUrl = "http://nexus";
  const member = { name: "integrator", agentId: "a_integrator", sessionId: "s_integrator" };

  function lane() {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn();
    const snapshot = { gatewayOffline: false, status: { gatewayUrl }, members: [member] };
    const getSnapshot = vi.fn().mockReturnValue(snapshot);
    const ui = { store: { getSnapshot }, ctx: { backend: { invoke }, fail } } as unknown as NexusUi;
    return { ui, invoke, fail, snapshot, getSnapshot };
  }

  it("uses the plugin verb with the captured binding and pre-allocated clientCommandId", async () => {
    const { ui, invoke } = lane();
    await compactLane(ui, member.name, member, gatewayUrl);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("compact", {
      name: member.name,
      agentId: member.agentId,
      sessionId: member.sessionId,
      expectedGatewayUrl: gatewayUrl,
      clientCommandId: expect.stringMatching(/^compact_/),
    });
  });

  it("refuses a new session under the captured name", async () => {
    const { ui, invoke, fail, snapshot, getSnapshot } = lane();
    getSnapshot.mockReturnValue({ ...snapshot, members: [{ ...member, sessionId: "s_new" }] });
    await expect(compactLane(ui, member.name, member, gatewayUrl)).rejects.toThrow("displayed session binding");
    expect(invoke).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith("nexus.compact(integrator)", expect.any(Error));
  });

  it("rejects a completed call from a Gateway that is no longer current", async () => {
    const { ui, invoke, snapshot, getSnapshot } = lane();
    invoke.mockImplementationOnce(async () => {
      getSnapshot.mockReturnValue({ ...snapshot, status: { gatewayUrl: "http://replacement" } });
    });
    await expect(compactLane(ui, member.name, member, gatewayUrl)).rejects.toThrow("displayed session binding");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("polls compact_status until done when compact returns pending", async () => {
    const { ui, invoke } = lane();
    invoke
      .mockResolvedValueOnce({ ok: true, status: "pending", clientCommandId: "cc_1", timeoutMs: 125000 })
      .mockResolvedValueOnce({ ok: true, status: "pending", clientCommandId: "cc_1", timeoutMs: 125000 })
      .mockResolvedValueOnce({ ok: true, status: "done", clientCommandId: "cc_1" });
    await compactLane(ui, member.name, member, gatewayUrl, undefined, { pollIntervalMs: 1 });
    expect(invoke.mock.calls).toEqual([
      ["compact", { name: member.name, agentId: member.agentId, sessionId: member.sessionId, expectedGatewayUrl: gatewayUrl, clientCommandId: expect.stringMatching(/^compact_/) }],
      ["compact_status", { name: member.name, agentId: member.agentId, sessionId: member.sessionId, expectedGatewayUrl: gatewayUrl, clientCommandId: "cc_1" }, { read: true }],
      ["compact_status", { name: member.name, agentId: member.agentId, sessionId: member.sessionId, expectedGatewayUrl: gatewayUrl, clientCommandId: "cc_1" }, { read: true }],
    ]);
  });

  it("stops polling immediately on abort, dispose, or binding change", async () => {
    const { ui, invoke, snapshot, getSnapshot } = lane();
    const controller = new AbortController();
    invoke.mockResolvedValue({ ok: true, status: "pending", clientCommandId: "cc_abort", timeoutMs: 125000 });
    const pending = compactLane(ui, member.name, member, gatewayUrl, undefined, {
      signal: controller.signal,
      pollIntervalMs: 50,
    });
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toThrow(/cancelled/i);
    expect(invoke).toHaveBeenCalledTimes(1);

    // Binding change between polls stops polling without calling compact_status again.
    invoke.mockClear();
    invoke
      .mockResolvedValueOnce({ ok: true, status: "pending", clientCommandId: "cc_bind", timeoutMs: 125000 })
      .mockImplementationOnce(async () => {
        getSnapshot.mockReturnValue({ ...snapshot, members: [{ ...member, sessionId: "s_other" }] });
        return { ok: true, status: "pending", clientCommandId: "cc_bind", timeoutMs: 125000 };
      });
    await expect(
      compactLane(ui, member.name, member, gatewayUrl, undefined, { pollIntervalMs: 1 }),
    ).rejects.toThrow("displayed session binding");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("throws CompactUncertainError preserving original clientCommandId when compact_status returns uncertain", async () => {
    const { ui, invoke } = lane();
    invoke
      .mockResolvedValueOnce({ ok: true, status: "pending", clientCommandId: "cc_orig", timeoutMs: 125000 })
      .mockResolvedValueOnce({
        ok: false,
        status: "uncertain",
        clientCommandId: "cc_orig",
        timeoutMs: 125000,
        error: "nexus command /compact: observe websocket disconnected for integrator",
      });
    const promise = compactLane(ui, member.name, member, gatewayUrl, undefined, { pollIntervalMs: 1 });
    await expect(promise).rejects.toBeInstanceOf(CompactUncertainError);
    await promise.catch((err) => {
      expect((err as CompactUncertainError).clientCommandId).toBe("cc_orig");
      expect((err as Error).message).toBe("observe websocket disconnected for integrator");
    });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("recovers by pre-allocated clientCommandId when initial compact IPC reply is lost", async () => {
    const { ui, invoke } = lane();
    let allocatedId = "";
    invoke.mockImplementation(async (verb, args) => {
      if (verb === "compact") {
        allocatedId = String((args as { clientCommandId?: string }).clientCommandId ?? "");
        const err = new Error("Error invoking remote method 'lens:invoke': BACKEND_TIMEOUT");
        (err as Error & { code?: string }).code = "BACKEND_TIMEOUT";
        throw err;
      }
      if (verb === "compact_status") {
        expect((args as { clientCommandId?: string }).clientCommandId).toBe(allocatedId);
        if (invoke.mock.calls.length === 2) {
          return { ok: true, status: "pending", clientCommandId: allocatedId, timeoutMs: 125000 };
        }
        return { ok: true, status: "done", clientCommandId: allocatedId };
      }
      throw new Error(`unexpected ${verb}`);
    });
    await compactLane(ui, member.name, member, gatewayUrl, undefined, { pollIntervalMs: 1 });
    expect(allocatedId).toMatch(/^compact_/);
    expect(invoke.mock.calls.map(([verb]) => verb)).toEqual([
      "compact",
      "compact_status",
      "compact_status",
    ]);

    // If recovery fails or returns uncertain, throws CompactUncertainError preserving allocatedId.
    invoke.mockReset();
    let uncertainAllocatedId = "";
    invoke.mockImplementation(async (verb, args) => {
      if (verb === "compact") {
        uncertainAllocatedId = String((args as { clientCommandId?: string }).clientCommandId ?? "");
        throw new Error("IPC channel closed");
      }
      return {
        ok: false,
        status: "uncertain",
        clientCommandId: uncertainAllocatedId,
        error: "command intent timed out after 120000ms",
      };
    });
    const uncertainPromise = compactLane(ui, member.name, member, gatewayUrl, undefined, { pollIntervalMs: 1 });
    await expect(uncertainPromise).rejects.toBeInstanceOf(CompactUncertainError);
    await uncertainPromise.catch((err) => {
      expect((err as CompactUncertainError).clientCommandId).toBe(uncertainAllocatedId);
    });

    // If recovery affirms status="refused", throws normal retriable Error (not CompactUncertainError).
    invoke.mockReset();
    invoke
      .mockRejectedValueOnce(new Error("headed_pre_entry_deferred: waiting for prompt"))
      .mockResolvedValueOnce({
        ok: false,
        status: "refused",
        error: "nexus command /compact: headed_pre_entry_deferred: waiting for prompt",
      });
    const refusedPromise = compactLane(ui, member.name, member, gatewayUrl, undefined, { pollIntervalMs: 1 });
    await expect(refusedPromise).rejects.toThrow("headed_pre_entry_deferred: waiting for prompt");
    await refusedPromise.catch((err) => {
      expect(err).not.toBeInstanceOf(CompactUncertainError);
    });
  });

  it("treats thrown compact_status poll error after pending as CompactUncertainError preserving original clientCommandId", async () => {
    const { ui, invoke } = lane();
    invoke
      .mockResolvedValueOnce({ ok: true, status: "pending", clientCommandId: "cc_poll_err", timeoutMs: 125000 })
      .mockRejectedValueOnce(new Error("IPC bridge timeout during compact_status"));
    const promise = compactLane(ui, member.name, member, gatewayUrl, undefined, { pollIntervalMs: 1 });
    await expect(promise).rejects.toBeInstanceOf(CompactUncertainError);
    await promise.catch((err) => {
      expect((err as CompactUncertainError).clientCommandId).toBe("cc_poll_err");
      expect((err as Error).message).toBe("IPC bridge timeout during compact_status");
    });
  });
});

describe("requestCompact", () => {
  const io = () => ({ compact: vi.fn().mockResolvedValue(undefined), sendPrompt: vi.fn().mockResolvedValue(undefined) });

  it("a bare /compact uses the compact call; a note on headed Claude goes as /compact <note>", async () => {
    const a = io();
    expect(await requestCompact({}, "no-note", a)).toEqual({ kind: "requested" });
    expect(a.compact).toHaveBeenCalledTimes(1);
    expect(a.sendPrompt).not.toHaveBeenCalled();
    const b = io();
    expect(await requestCompact({ note: "keep X" }, "full", b)).toEqual({ kind: "requested" });
    expect(b.sendPrompt).toHaveBeenCalledWith("/compact keep X");
    expect(b.compact).not.toHaveBeenCalled();
  });

  it("never fails silently: a note a lane can't carry, an unsupported lane, or a failed call has a reason", async () => {
    const a = io();
    const noted = await requestCompact({ note: "keep X" }, "no-note", a);
    expect(noted.kind).toBe("failed");
    expect(a.compact).not.toHaveBeenCalled();
    expect((await requestCompact({}, "unsupported", io())).kind).toBe("failed");
    const c = io();
    c.compact.mockRejectedValue(new Error("unsupported slash command /compact for claude"));
    expect(await requestCompact({}, "no-note", c)).toEqual({ kind: "failed", reason: "unsupported slash command /compact for claude" });
    c.compact.mockRejectedValue("Gateway disconnected");
    expect(await requestCompact({}, "no-note", c)).toEqual({ kind: "failed", reason: "Gateway disconnected" });
    c.compact.mockRejectedValue(
      new Error(
        "Error invoking remote method 'lens:invoke': Error: nexus.compact: nexus command /compact: headed_pre_entry_deferred: waiting for prompt",
      ),
    );
    expect(await requestCompact({}, "no-note", c)).toEqual({
      kind: "failed",
      reason: "headed_pre_entry_deferred: waiting for prompt",
    });
    c.compact.mockRejectedValue(
      new Error(
        "Error invoking remote method 'lens:invoke': Error: nexus.compact_status: nexus command /compact: headed_pre_entry_deferred: poll error",
      ),
    );
    expect(await requestCompact({}, "no-note", c)).toEqual({
      kind: "failed",
      reason: "headed_pre_entry_deferred: poll error",
    });
  });

  it("maps CompactUncertainError to kind=uncertain preserving clientCommandId instead of retriable failed", async () => {
    const c = io();
    c.compact.mockRejectedValue(
      new CompactUncertainError("cc_uncertain_1", "observe websocket disconnected for integrator"),
    );
    expect(await requestCompact({}, "no-note", c)).toEqual({
      kind: "uncertain",
      clientCommandId: "cc_uncertain_1",
      reason: "observe websocket disconnected for integrator",
    });
  });
});

describe("compactPhase", () => {
  const none = { active: null, lastCompleted: null };
  const episode = (over: Record<string, unknown>) => ({ operationId: "cc-1", phase: "started", ...over }) as never;
  const request = { outcome: { kind: "requested" as const } };
  const observedRequest = { ...request, episode: { operationId: "cc-1", source: "claude-hook" } };

  it("requested until the lane reports compacting, then done briefly after the verified end", () => {
    expect(compactPhase({ request, compaction: none, now: 1100 })).toBe("requested");
    expect(compactPhase({ request: observedRequest, compaction: { active: episode({ source: "claude-hook" }), lastCompleted: null }, now: 1200 })).toBe("compacting");
    const ended = { active: null, lastCompleted: episode({ phase: "ended", source: "claude-hook", observedAtMs: 5000 }) };
    expect(compactPhase({ request: observedRequest, compaction: ended, now: 5500 })).toBe("done");
    expect(compactPhase({ request: observedRequest, compaction: ended, now: 9000 })).toBe("idle");
  });

  it("uses only Lens's observation time for the done confirmation", () => {
    const lastCompleted = episode({ phase: "ended", source: "claude-hook", endedAt: 5100 });
    expect(compactPhase({ request: observedRequest, compaction: { active: null, lastCompleted }, now: 5500 })).toBe("idle");
  });

  it("an automatic compaction shows compacting with no request, and a failed or uncertain request maps distinctly", () => {
    expect(compactPhase({ request: null, compaction: { active: episode({ trigger: "auto" }), lastCompleted: null }, now: 1 })).toBe("compacting");
    expect(compactPhase({ request: { outcome: { kind: "failed", reason: "x" } }, compaction: none, now: 2 })).toBe("failed");
    expect(
      compactPhase({
        request: { outcome: { kind: "uncertain", clientCommandId: "cc_1", reason: "lost reply" }, settled: true },
        compaction: none,
        now: 2,
      }),
    ).toBe("uncertain");
    expect(compactPhase({ request: null, compaction: none, now: 2 })).toBe("idle");
  });

  it("keeps independent episodes separate from the request's observed live start", () => {
    for (const compaction of [
      { active: episode({ startRevision: 4 }), lastCompleted: null },
      { active: null, lastCompleted: episode({ phase: "ended", startRevision: 4, observedAtMs: 5 }) },
    ]) {
      expect(compactPhase({ request, compaction, now: 6 })).toBe("requested");
    }
    for (const lastCompleted of [
      episode({ phase: "ended", operationId: "older", source: "claude-hook", observedAtMs: 5 }),
      episode({ phase: "ended", operationId: "automatic", source: "claude-hook", trigger: "auto", observedAtMs: 5 }),
      episode({ phase: "ended", source: "other-source", trigger: "manual", observedAtMs: 5 }),
    ]) {
      expect(compactPhase({ request: observedRequest, compaction: { active: null, lastCompleted }, now: 6 })).toBe("idle");
    }
    expect(compactPhase({ request: observedRequest, compaction: none, now: 6 })).toBe("idle");
  });
});
