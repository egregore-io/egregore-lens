import { describe, expect, it, vi } from "vitest";
import { compactLane, compactPhase, compactSupport, parseCompactCommand, requestCompact } from "./composerCompact";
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
  const member = { name: "harbor", agentId: "a_harbor", sessionId: "s_harbor" };

  function lane() {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const fail = vi.fn();
    const snapshot = { gatewayOffline: false, status: { gatewayUrl }, members: [member] };
    const getSnapshot = vi.fn().mockReturnValue(snapshot);
    const ui = { store: { getSnapshot }, ctx: { backend: { invoke }, fail } } as unknown as NexusUi;
    return { ui, invoke, fail, snapshot, getSnapshot };
  }

  it("uses the plugin verb with the captured binding", async () => {
    const { ui, invoke } = lane();
    await compactLane(ui, member.name, member, gatewayUrl);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("compact", {
      name: member.name,
      agentId: member.agentId,
      sessionId: member.sessionId,
      expectedGatewayUrl: gatewayUrl,
    });
  });

  it("refuses a new session under the captured name", async () => {
    const { ui, invoke, fail, snapshot, getSnapshot } = lane();
    getSnapshot.mockReturnValue({ ...snapshot, members: [{ ...member, sessionId: "s_new" }] });
    await expect(compactLane(ui, member.name, member, gatewayUrl)).rejects.toThrow("displayed session binding");
    expect(invoke).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith("nexus.compact(harbor)", expect.any(Error));
  });

  it("rejects a completed call from a Gateway that is no longer current", async () => {
    const { ui, invoke, snapshot, getSnapshot } = lane();
    invoke.mockImplementationOnce(async () => {
      getSnapshot.mockReturnValue({ ...snapshot, status: { gatewayUrl: "http://replacement" } });
    });
    await expect(compactLane(ui, member.name, member, gatewayUrl)).rejects.toThrow("displayed session binding");
    expect(invoke).toHaveBeenCalledTimes(1);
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

  it("an automatic compaction shows compacting with no request, and a failed request shows failed", () => {
    expect(compactPhase({ request: null, compaction: { active: episode({ trigger: "auto" }), lastCompleted: null }, now: 1 })).toBe("compacting");
    expect(compactPhase({ request: { outcome: { kind: "failed", reason: "x" } }, compaction: none, now: 2 })).toBe("failed");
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
