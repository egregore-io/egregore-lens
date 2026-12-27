// @vitest-environment jsdom
// When Gateway saved history fails, Lens reads the same page from the
// session's PACT recording on the desktop (session_transcript_recording) and
// shows it with the PACT created_at. A later Gateway page reconciles by row id.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { NexusUi } from "./runtime";
import type { PluginContext } from "./plugin-api";
import { resetNexusStatusCacheForTest } from "./nexusStatusCache";
import { RecordingHistoryMark } from "./components/StatusBanner";
import { formatLoadErrorBanner } from "./components/conversationBanners";
import admission from "../../../electron/mobileAdmission.json";

const phone = vi.hoisted(() => ({ data: new Map<string, unknown>(), active: false }));
vi.mock("@/lib/phoneCache", () => ({
  phoneRead: async (key: string) => structuredClone(phone.data.get(key)),
  phoneWrite: async (key: string, value: unknown) => { phone.data.set(key, structuredClone(value)); },
  phoneCacheActive: () => phone.active,
  subscribePhoneCacheReset: () => () => undefined,
  phoneStorage: {
    getItem: (key: string) => phone.data.get(key) ?? null,
    setItem: (key: string, value: string) => phone.data.set(key, value),
    removeItem: (key: string) => phone.data.delete(key),
  },
}));

const gateway = "https://node.test";
const lane = { agentId: "a_one", sessionId: "s_one", gatewayUrl: gateway };
const member = { ...lane, name: "one", agent: "claude", role: null, presence: "online", currentWork: null };
const viewer = { gatewayUrl: gateway, localOperatorName: "fixture", localOperatorProject: "default" };
// PACT created_at of three replies, minutes apart (14:20, 14:30, 14:40 PHT).
const T1 = 1_797_834_000_000;
const T2 = T1 + 600_000;
const T3 = T1 + 1_200_000;
const HISTORY_404 = "Gateway saved history unavailable: GatewayError (HTTP 404: not_found)";

const hookRow = (itemId: string, when: number, revision: number) => {
  const id = `nexus-hook:v1:${itemId}`;
  const binding = { gateway, agentId: lane.agentId, sessionId: lane.sessionId };
  return {
    id, occurrenceId: id, role: "evidence", messageId: null, tool: null, text: `reply ${itemId}`, when, source: "pact",
    evidence: {
      binding, recordingId: "rec-1", nativeVersion: { fileIdentity: "file", branchId: "main", revision },
      kind: "text", label: "agent hook observation",
      entry: {
        branch_id: "main", revision, ordinal: 0, created_at_ms: when,
        record: {
          schema: "nexus.recording.hook.v1", kind: "nexus.recording.hook.v1", record_id: `hook_${revision}`,
          content_refs: [], external_refs: [], index_keys: [], created_at_ms: when,
          payload: { version: 1, binding, generation: "gen-1", event: {
            protocol: "nexus.agent-hook/v1", invocationId: `inv_${revision}`,
            binding: { agentId: lane.agentId, runtimeId: lane.sessionId, sessionId: lane.sessionId },
            document: { kind: "text", data: { itemId, text: `reply ${itemId}` } },
          } },
        },
      },
    },
  };
};
const pagesOf = (rows: ReturnType<typeof hookRow>[], revision: number) => ({
  mode: "replace", events: rows, head: { root_id: "file", revision },
  has_before: false, cursors: { before: null, after: { row_id: "cursor-" + revision } },
});
const recorded = () => pagesOf([hookRow("m-1", T1, 1), hookRow("m-2", T2, 2)], 2);

let gatewayHistory: "fail" | "ok" | "stale" = "fail";
let gatewayPage = recorded();
let recording: "ok" | "fail" = "ok";
const instances: NexusUi[] = [];

const answer = { id: "live-answer", role: "agent", when: T3, text: "live answer" };
function setup(tail: typeof answer[] = []) {
  let push!: (event: unknown) => void;
  const invoke = vi.fn(async (verb: string, _args?: Record<string, unknown>) => {
    if (verb === "status") return { ...viewer, connected: true, configured: true, writeAuthenticated: true, recordingMode: "gateway" };
    if (verb === "members") return { members: [member] };
    if (verb === "threads") return { threads: [] };
    if (verb === "session_transcript_cached") return null;
    if (verb === "session_transcript") {
      if (gatewayHistory === "fail") throw new Error(HISTORY_404);
      if (gatewayHistory === "stale") throw new Error("Gateway history scope changed; discard stale read");
      return gatewayPage;
    }
    if (verb === "session_transcript_recording") {
      if (recording === "fail") throw new Error("no saved recording for this Gateway on this computer");
      return { ...recorded(), history_source: "recording" };
    }
    if (verb === "observe_tail") return { events: tail, live: true };
    if (verb === "queue_snapshot") return { sessionId: lane.sessionId, commands: [] };
    return {};
  });
  const ui = new NexusUi({
    backend: { invoke }, storage: { get: (_: string, v: unknown) => v }, fail: vi.fn(),
    events: { on: (channel: string, handler: (event: unknown) => void) => {
      if (channel === "session-stream") push = handler;
      return () => undefined;
    } },
  } as unknown as PluginContext);
  instances.push(ui);
  const key = ui.sessionLaneKey("one", lane);
  const historyErrors: Array<string | null> = [];
  ui.subscribeSessionHistory(key, (error) => historyErrors.push(error));
  const recordingChanges = vi.fn();
  ui.subscribeSessionRecording(key, recordingChanges);
  const count = (verb: string) => invoke.mock.calls.filter(([v]) => v === verb).length;
  return { ui, invoke, key, historyErrors, recordingChanges, count, push };
}

function replies(ui: NexusUi) {
  return ui.sessionConversationRows("one", "fixture", lane)
    .filter((r) => r.body.startsWith("reply"))
    .map((r) => [r.key, r.body, r.when]);
}

beforeEach(() => {
  phone.data.clear();
  resetNexusStatusCacheForTest();
  gatewayHistory = "fail";
  gatewayPage = recorded();
  recording = "ok";
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
});
afterEach(() => {
  instances.splice(0).forEach((ui) => ui.dispose());
  vi.useRealTimers();
  resetNexusStatusCacheForTest();
  delete document.documentElement.dataset.lensMobile;
  phone.active = false;
});

describe.each([["desktop", false], ["phone", true]] as const)("%s: Gateway history fails", (_name, mobile) => {
  beforeEach(() => {
    phone.active = mobile;
    if (mobile) document.documentElement.dataset.lensMobile = "true";
  });

  it("reads the same page from the PACT recording, with its created_at, and no history error", async () => {
    const { ui, invoke, key, historyErrors, count } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    expect(count("session_transcript")).toBe(1);
    expect(count("session_transcript_recording")).toBe(1);
    const gatewayArgs = invoke.mock.calls.find(([v]) => v === "session_transcript")![1];
    const recordingArgs = invoke.mock.calls.find(([v]) => v === "session_transcript_recording")![1];
    // The exact lane and window the failed read asked for.
    expect(recordingArgs).toEqual(gatewayArgs);
    expect(recordingArgs).toMatchObject({ agentId: "a_one", sessionId: "s_one", expectedGatewayUrl: gateway, syncLatest: true });
    expect(replies(ui).map(([, body, when]) => [body, when])).toEqual([["reply m-1", T1], ["reply m-2", T2]]);
    expect(ui.sessionHistoryFromRecording(key)).toBe(true);
    expect(historyErrors.filter((e) => e !== null)).toEqual([]);
  });

  it("clears the fallback when live observation also provides an answer", async () => {
    const { ui, key, count } = setup([answer]);
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    expect(count("session_transcript_recording")).toBe(1);
    expect(ui.sessionHistoryFromRecording(key)).toBe(false);
    expect(replies(ui)).toHaveLength(2);
  });

  it("clears the fallback on an exact live answer, not on an operator row", async () => {
    const { ui, key, push, recordingChanges } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    const event = { session:"one", laneKey:key, gateway, agentId:lane.agentId, runtimeSessionId:lane.sessionId, op:"upsert" };
    push({ ...event, row:{ ...answer, id:"question", role:"operator" } });
    await vi.advanceTimersByTimeAsync(32);
    expect(ui.sessionHistoryFromRecording(key)).toBe(true);
    push({ ...event, row:answer });
    await vi.advanceTimersByTimeAsync(32);
    expect(ui.sessionHistoryFromRecording(key)).toBe(false);
    expect(recordingChanges).toHaveBeenCalledTimes(2);
    expect(replies(ui)).toHaveLength(2);
  });

  it("reconciles by row id when Gateway history returns: no duplicates, same order, mark cleared", async () => {
    const { ui, key, recordingChanges } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    const before = replies(ui);
    expect(recordingChanges).toHaveBeenCalledTimes(1);
    gatewayHistory = "ok";
    gatewayPage = pagesOf([hookRow("m-1", T1, 1), hookRow("m-2", T2, 2), hookRow("m-3", T3, 3)], 3);
    await ui.refreshSessionDelta("one", lane);
    const after = replies(ui);
    expect(after.slice(0, 2)).toEqual(before);
    expect(after.map(([, body, when]) => [body, when])).toEqual([["reply m-1", T1], ["reply m-2", T2], ["reply m-3", T3]]);
    expect(new Set(after.map(([rowKey]) => rowKey)).size).toBe(after.length);
    // The store holds each saved record once: the Gateway rows replaced the recorded ones by id.
    expect([...ui.sessionStream.getSnapshot(key).rows.keys()].filter((id) => id.startsWith("nexus-hook:"))).toEqual([
      "nexus-hook:v1:m-1", "nexus-hook:v1:m-2", "nexus-hook:v1:m-3",
    ]);
    expect(ui.sessionHistoryFromRecording(key)).toBe(false);
    expect(recordingChanges).toHaveBeenCalledTimes(2);
  });

  it("shows an honest error when the recording cannot be read either", async () => {
    recording = "fail";
    const { ui, key, historyErrors } = setup();
    await ui.store.refresh();
    await expect(ui.bootstrapSession("one", lane.sessionId, true, lane)).rejects.toThrow(
      /HTTP 404.*saved recording could not be read either: no saved recording/,
    );
    expect(historyErrors.at(-1)).toMatch(/HTTP 404: not_found\)\. The saved recording could not be read either/);
    expect(ui.sessionHistoryFromRecording(key)).toBe(false);
  });

  it("is event-driven: no repeated reads while the fallback is shown", async () => {
    const { ui, count } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane);
    const reads = [count("session_transcript"), count("session_transcript_recording")];
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect([count("session_transcript"), count("session_transcript_recording")]).toEqual(reads);
  });
});

describe("the fallback never stands in for a read that did not fail", () => {
  it("leaves a stale-source read to the existing discard path", async () => {
    gatewayHistory = "stale";
    const { ui, count } = setup();
    await ui.store.refresh();
    await ui.bootstrapSession("one", lane.sessionId, true, lane).catch(() => undefined);
    expect(count("session_transcript_recording")).toBe(0);
  });

  it("does not read a remote lane's recording on this desktop", async () => {
    const { ui, count } = setup();
    await ui.store.refresh();
    const remote = { ...lane, node: "peer-node" };
    await ui.bootstrapSession("one", lane.sessionId, true, remote).catch(() => undefined);
    expect(count("session_transcript_recording")).toBe(0);
  });

  it("is a phone-callable read over the mobile transport", () => {
    expect(admission.extraReads).toContain("nexus.session_transcript_recording");
  });
});

describe("RecordingHistoryMark", () => {
  it("is a quiet status mark using the cached-mark tokens", () => {
    render(<RecordingHistoryMark />);
    const mark = screen.getByTestId("nexus-recording-history-mark");
    expect(mark.getAttribute("role")).toBe("status");
    expect(mark.className).toBe("nx-cached-mark");
    expect(mark.textContent).toBe("From recording");
  });
});

describe("history error banner", () => {
  it("says honestly that the recording was tried too", () => {
    expect(formatLoadErrorBanner("Could not load history for one",
      `${HISTORY_404}. The saved recording could not be read either: no saved recording for this Gateway on this computer`).detail)
      .toBe("Saved history could not be loaded right now, and this session's saved recording could not be read either.");
    expect(formatLoadErrorBanner("Could not load history for one", HISTORY_404).detail)
      .toBe("Saved history could not be loaded right now.");
  });
});
