// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LensMessageView } from "@/ui/features/chat/lens-copilot/components/LensMessageView";
import type { LensChatViewModel } from "@/ui/features/chat/lens-copilot/adapters/chatContractAdapter";
import { toast, dismissToast } from "@/stores/toasts";
import { NexusUi, type NexusSessionLaneAuthority } from "./runtime";
import {
  NexusSessionStreamStore,
  SESSION_STREAM_ROW_LIMIT,
  type NexusStreamRow,
} from "./sessionStreamStore";
import {
  orderConversationRows,
  SessionOrderAuditor,
} from "./conversationOrder";
import { flushChatStreamLogsNow } from "./chatStreamLog";
import { formatLoadErrorBanner } from "./components/conversationBanners";
import type { NexusConversationRow } from "./chatContract";

vi.mock("@/stores/userActions", () => ({
  surfaceUserActionError: vi.fn(),
  runUserAction: vi.fn(),
  fireUserAction: vi.fn(),
}));

const GATEWAY = "http://127.0.0.1:4100";
const PHONE_REANCHOR_LANE: NexusSessionLaneAuthority = {
  agentId: "a_s_2222222200025865b5f9a91c2944b4f4",
  sessionId: "s_01234567000362983e6b3eff47989095",
  gatewayUrl: GATEWAY,
};
const CODEX_LANE: NexusSessionLaneAuthority = {
  agentId: "a_s_1111111100899fc3988d980b1b0cf77a",
  sessionId: "s_33333333008a61e1913ff19e8344b177",
  gatewayUrl: GATEWAY,
};

function savedHookRow(
  rev: number,
  doc: Record<string, unknown>,
  whenMs: number,
  rootId = "file-root",
  occurrenceId?: string,
): NexusStreamRow {
  const id = `nexus-hook:v1:${rootId}:${rev}:0`;
  return {
    id,
    occurrenceId: occurrenceId ?? id,
    role: doc.kind === "user_input" ? "operator" : "agent",
    text: "",
    when: whenMs,
    evidence: {
      binding: {
        gateway: GATEWAY,
        agentId: "a_test",
        sessionId: "s_test",
      },
      recordingId: `rec-id-${rootId}`,
      kind: "hook",
      label: String(doc.kind ?? "hook"),
      entry: {
        revision: rev,
        ordinal: 0,
        branch_id: "main",
        record: {
          schema: "nexus.recording.hook.v1",
          record_id: `rec-${rev}`,
          ts_ns: whenMs * 1_000_000,
          payload: {
            event: {
              document: doc,
            },
          },
        },
      },
      nativeVersion: { fileIdentity: rootId, branchId: "main", revision: rev },
    },
  };
}

function makeHarness(options: {
  agentName: string;
  lane: NexusSessionLaneAuthority;
  harnessKind?: "claude" | "codex";
  onTranscript: (args: Record<string, unknown>) => unknown | Promise<unknown>;
  onObserveTail?: (args: Record<string, unknown>) => unknown | Promise<unknown>;
}) {
  const { agentName, lane, harnessKind = "claude", onTranscript, onObserveTail } = options;
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    switch (verb) {
      case "status":
        return {
          connected: true,
          gatewayUrl: GATEWAY,
          recordingMode: "gateway",
          operator: "Supervisor",
          me: "Supervisor",
          writeAuthenticated: true,
        };
      case "members":
        return {
          members: [
            {
              name: agentName,
              agentId: lane.agentId,
              sessionId: lane.sessionId,
              agent: harnessKind,
              presence: "active",
            },
          ],
        };
      case "threads":
        return { threads: [] };
      case "observe_tail":
        return onObserveTail
          ? onObserveTail(args)
          : { events: [], live: true, turnActive: false };
      case "session_transcript":
        return onTranscript(args);
      case "observe_session":
      case "unobserve_session":
      case "watch_session":
      case "unwatch_session":
        return { ok: true };
      default:
        return {};
    }
  });
  const ui = new NexusUi({
    backend: { invoke },
    events: {
      on: (event: string, cb: (payload: unknown) => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(cb);
        listeners.set(event, set);
        return () => set.delete(cb);
      },
    },
    fail: vi.fn(),
  } as never);
  const emit = (event: string, payload: unknown) => {
    for (const cb of listeners.get(event) ?? []) cb(payload);
  };
  return { ui, invoke, emit };
}

function captureLogs() {
  const logged: Array<Record<string, unknown>> = [];
  const prevBridge = (globalThis as Record<string, unknown>).lensElectron;
  (globalThis as Record<string, unknown>).lensElectron = {
    invoke: vi.fn(async () => ({ appended: 0 })),
  };
  for (let i = 0; i < 6; i += 1) flushChatStreamLogsNow();
  (globalThis as Record<string, unknown>).lensElectron = {
    invoke: vi.fn(async (cmd: string, args: { entries?: Array<Record<string, unknown>> }) => {
      if (cmd === "logs.append_nexus_events" && Array.isArray(args?.entries)) {
        logged.push(...args.entries);
      }
      return { appended: args?.entries?.length ?? 0 };
    }),
  };
  return {
    logged,
    flush() {
      for (let i = 0; i < 6; i += 1) flushChatStreamLogsNow();
    },
    restore() {
      if (prevBridge === undefined) {
        delete (globalThis as Record<string, unknown>).lensElectron;
      } else {
        (globalThis as Record<string, unknown>).lensElectron = prevBridge;
      }
    },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Chat stability fix bundle (phone reanchor/dedupe, Codex lane thrash, 20:03:41 sample, invalid_cursor, bottom-up stability)", () => {
  it("1. Phone replay: collapses nexus-occurrence:v1:* & bus:m_* duplicates, retires stale 2h-old live rows on front-trim, never pins old rows to bottom, and stops clean_reanchor_forced loop on live chats", async () => {
    const logs = captureLogs();
    try {
      const baseTs = 1_797_678_000_000; // ~11:00Z real epoch ms
      const twoHoursEarlier = baseTs - 2 * 60 * 60 * 1000; // ~09:00Z
      const totalSaved = SESSION_STREAM_ROW_LIMIT;

      // Build 300 saved PACT rows (11:00Z..11:25Z) including nexus-occurrence:revision 1:* text & bus:m_* user_input.
      const savedRows: NexusStreamRow[] = [];
      for (let i = 1; i <= totalSaved; i += 1) {
        const ts = baseTs + i * 5000;
        if (i === 2) {
          savedRows.push(
            savedHookRow(
              i,
              {
                kind: "text",
                data: {
                  occurrenceId: "nexus-occurrence:v1:evicted-reply-2",
                  text: "Evicted occurrence reply",
                },
              },
              ts,
              "file-planner",
            ),
          );
        } else if (i === 3) {
          savedRows.push(
            savedHookRow(
              i,
              {
                kind: "user_input",
                data: {
                  messageId: "bus:m_evicted_dm_3",
                  text: "Evicted bus DM",
                },
              },
              ts,
              "file-planner",
            ),
          );
        } else if (i === totalSaved) {
          savedRows.push(
            savedHookRow(
              i,
              {
                kind: "text",
                data: {
                  occurrenceId: "nexus-occurrence:v1:live-dup-reply",
                  text: "bq never wedge",
                },
              },
              ts,
              "file-planner",
            ),
          );
        } else {
          savedRows.push(
            savedHookRow(
              i,
              { kind: "text", data: { itemId: `item-${i}`, text: `Saved ${i}` } },
              ts,
              "file-planner",
            ),
          );
        }
      }

      const transcriptCalls: Array<Record<string, unknown>> = [];
      const { ui } = makeHarness({
        agentName: "planner",
        lane: PHONE_REANCHOR_LANE,
        onTranscript: (args) => {
          transcriptCalls.push(args);
          if (args.direction === "after") {
            return {
              mode: "append",
              events: [
                savedHookRow(
                  totalSaved + 1,
                  { kind: "text", data: { itemId: "item-new-301", text: "New delta 301" } },
                  baseTs + (totalSaved + 1) * 5000,
                  "file-planner",
                ),
              ],
              has_before: true,
              has_after: false,
              head: { root_id: "file-planner", revision: totalSaved + 1 },
              cursors: { after: { row_id: `opaque-a${totalSaved + 1}`, seq: totalSaved + 1 } },
            };
          }
          return {
            mode: "replace",
            events: savedRows.slice(-40),
            has_before: true,
            has_after: false,
            head: { root_id: "file-planner", revision: totalSaved },
            cursors: {
              before: { row_id: `opaque-b${totalSaved - 39}`, seq: totalSaved - 39 },
              after: { row_id: `opaque-a${totalSaved}`, seq: totalSaved },
            },
          };
        },
        onObserveTail: () => ({
          live: true,
          turnActive: false,
          events: [
            {
              id: "nexus-occurrence:v1:live-dup-reply",
              occurrenceId: "nexus-occurrence:v1:live-dup-reply",
              messageId: "nexus-occurrence:v1:live-dup-reply",
              role: "agent",
              text: "bq never wedge",
              when: baseTs + totalSaved * 5000,
              settled: true,
            },
          ],
        }),
      });
      await ui.store.refresh();
      const key = ui.sessionLaneKey("planner", PHONE_REANCHOR_LANE);
      const release = ui.retainSessionObserver("planner", PHONE_REANCHOR_LANE.sessionId, PHONE_REANCHOR_LANE);
      try {
        ui.sessionStream.bindRuntimeSession(key, PHONE_REANCHOR_LANE.sessionId);
        // Step A: Seed 296 saved PACT rows + 4 live copies (at the 300-row cap),
        // then apply 5 live turns so real front-trimming evicts saved rows 1..5 and
        // flips beforeCursorSynthetic = true (matching the 19:25-19:30 PHT phone log).
        const seededSaved = savedRows.slice(0, totalSaved - 5);
        const tailSavedRev = seededSaved.length;
        ui.sessionStream.seed(
          key,
          [
            ...seededSaved.slice(0, seededSaved.length - 10),
            {
              id: "nexus-occurrence:v1:evicted-reply-2",
              occurrenceId: "nexus-occurrence:v1:evicted-reply-2",
              messageId: "nexus-occurrence:v1:evicted-reply-2",
              role: "agent",
              text: "Evicted occurrence reply",
              when: baseTs + 2 * 5000,
              settled: true,
            },
            {
              id: "live-bus-3",
              occurrenceId: "live-bus-3",
              messageId: "bus:m_evicted_dm_3",
              role: "operator",
              text: "Evicted bus DM",
              when: baseTs + 3 * 5000,
              settled: true,
            },
            {
              id: "live-orphan-0932",
              occurrenceId: "live-orphan-0932",
              messageId: "lens:nexus:planner:mxu7y3b6:qx83buhh",
              role: "operator",
              text: "Supervisor 09:32Z message",
              when: twoHoursEarlier,
              settled: true,
            },
            ...seededSaved.slice(seededSaved.length - 10),
            savedRows[totalSaved - 1]!,
            {
              id: "nexus-occurrence:v1:live-dup-reply",
              occurrenceId: "nexus-occurrence:v1:live-dup-reply",
              messageId: "nexus-occurrence:v1:live-dup-reply",
              role: "agent",
              text: "bq never wedge",
              when: baseTs + totalSaved * 5000,
              settled: true,
            },
          ],
          false,
          0,
          {
            canonicalRowIds: [...seededSaved.map((r) => r.id!), savedRows[totalSaved - 1]!.id!],
            canonicalContent: [...seededSaved, savedRows[totalSaved - 1]!],
            hasBefore: true,
            hasAfter: false,
            beforeCursor: { rowId: "opaque-b1", seq: 1 },
            afterCursor: { rowId: `opaque-a${totalSaved}`, seq: totalSaved },
            headRootId: "file-planner",
            headRevision: totalSaved,
          },
        );
        // Push 5 new live rows past SESSION_STREAM_ROW_LIMIT to trigger front-trim of rows 1..5.
        for (let k = 0; k < 5; k += 1) {
          ui.sessionStream.apply({
            session: key,
            op: "upsert",
            row: {
              id: `live-overflow-${k}`,
              occurrenceId: `live-overflow-${k}`,
              role: "agent",
              text: `Live turn ${k}`,
              when: baseTs + (tailSavedRev + 10 + k) * 5000,
              settled: true,
            },
          });
        }

        const snapAfterTrim = ui.sessionStream.getSnapshot(key);
        // Evicted occurrenceId, bus:m_*, and 2h-old orphaned user row must ALL be retired!
        expect(snapAfterTrim.rows.has("nexus-occurrence:v1:evicted-reply-2")).toBe(false);
        expect(snapAfterTrim.rows.has("live-bus-3")).toBe(false);
        // Nobody knows this one to be saved. It stays, but at the top, never at the bottom.
        expect(snapAfterTrim.rows.has("live-orphan-0932")).toBe(true);
        expect(ui.sessionConversationRows("planner", "Me", PHONE_REANCHOR_LANE).map((row) => row.body)[0]).toBe("Supervisor 09:32Z message");
        expect(snapAfterTrim.beforeCursorSynthetic).toBe(true);

        // Live nexus-occurrence:revision 1:live-dup-reply must collapse with its PACT twin (count === 1, zero duplicate!).
        const projected = ui.sessionConversationRows("planner", "Supervisor", PHONE_REANCHOR_LANE);
        expect(projected.filter((r) => r.body === "bq never wedge")).toHaveLength(1);

        // Next live refresh on active (non-cached-only) lane must use warm incremental direction="after"
        // (NO clean_reanchor_forced loop, NO wiping 299 rows down to 40!).
        const rowsBeforeDelta = snapAfterTrim.rows.size;
        await ui.refreshSessionDelta("planner", PHONE_REANCHOR_LANE);
        expect(transcriptCalls).toHaveLength(1);
        expect(transcriptCalls[0]).toMatchObject({
          direction: "after",
          anchorRowId: `opaque-a${totalSaved}`,
          anchorSeq: totalSaved,
        });
        expect(ui.sessionStream.getSnapshot(key).rows.size).toBeGreaterThanOrEqual(rowsBeforeDelta - 5);

        logs.flush();
        expect(
          logs.logged.some((e) => e.event === "chat.history.clean_reanchor_forced"),
        ).toBe(false);

        // Defense-in-depth in deliveryOrder: even if an older settled row had an evicted
        // afterAnchors reference, it must NEVER be pinned to the bottom below later replies.
        const ordered = orderConversationRows([
          {
            key: "pact-1",
            rowSource: "pact",
            when: baseTs + 10_000,
            body: "11:00:10 reply",
            author: "planner",
            authorKind: "claude",
            mine: false,
            order: { kind: "pact", rev: 100, ordinal: 0 },
          } as unknown as NexusConversationRow,
          {
            key: "pact-2",
            rowSource: "pact",
            when: baseTs + 120_000,
            body: "11:02:00 reply",
            author: "planner",
            authorKind: "claude",
            mine: false,
            order: { kind: "pact", rev: 101, ordinal: 0 },
          } as unknown as NexusConversationRow,
          {
            key: "old-user",
            rowSource: "live",
            when: twoHoursEarlier,
            body: "Supervisor 09:32Z message",
            author: "Supervisor",
            authorKind: "human",
            mine: true,
            order: {
              kind: "arrival",
              tsMs: twoHoursEarlier,
              afterAnchors: ["evicted-anchor-key"],
              placeByOrder: true,
            },
          } as unknown as NexusConversationRow,
        ]);
        expect(ordered.map((r) => r.key)).toEqual(["old-user", "pact-1", "pact-2"]);
      } finally {
        release();
        ui.dispose();
      }
    } finally {
      logs.restore();
    }
  });

  it("2. Codex replay: background transcript_updated while hasAfter=true never tailResets or wipes visible rows; warm hydrate skips PACT-only early paint; LensMessageView caps pinned auto-loadBefore", async () => {
    const logs = captureLogs();
    try {
      const baseTs = 1_797_680_000_000;
      const olderPage = Array.from({ length: 40 }, (_, i) =>
        savedHookRow(
          1 + i,
          { kind: "text", data: { itemId: `old-${1 + i}`, text: `Older ${1 + i}` } },
          baseTs + (1 + i) * 1000,
          "file-drafter",
        ),
      );
      const newestTail = Array.from({ length: 40 }, (_, i) =>
        savedHookRow(
          501 + i,
          { kind: "text", data: { itemId: `tail-${501 + i}`, text: `Tail ${501 + i}` } },
          baseTs + (501 + i) * 1000,
          "file-drafter",
        ),
      );

      let resolveObserve!: (value: unknown) => void;
      let transcriptCalls = 0;
      const { ui, emit } = makeHarness({
        agentName: "Drafter",
        lane: CODEX_LANE,
        harnessKind: "codex",
        onTranscript: () => {
          transcriptCalls += 1;
          return {
            mode: "replace",
            events: newestTail,
            has_before: true,
            has_after: false,
            head: { root_id: "file-drafter", revision: 540 },
            cursors: {
              before: { row_id: "opaque-b501", seq: 501 },
              after: { row_id: "opaque-a540", seq: 540 },
            },
          };
        },
        onObserveTail: () =>
          new Promise((resolve) => {
            resolveObserve = resolve;
          }),
      });
      await ui.store.refresh();
      const key = ui.sessionLaneKey("Drafter", CODEX_LANE);
      const release = ui.retainSessionObserver("Drafter", CODEX_LANE.sessionId, CODEX_LANE);
      try {
        ui.sessionStream.bindRuntimeSession(key, CODEX_LANE.sessionId);
        // Simulate scrolled-up window where prependPage set hasAfter=true.
        ui.sessionStream.seed(key, olderPage, false, 0, {
          canonicalRowIds: olderPage.map((r) => r.id!),
          canonicalContent: olderPage,
          hasBefore: true,
          hasAfter: true,
          beforeCursor: { rowId: "opaque-b1", seq: 1 },
          afterCursor: { rowId: "opaque-a40", seq: 40 },
          headRootId: "file-drafter",
          headRevision: 540,
        });

        // Background transcript_updated push arrives while hasAfter=true:
        // must NOT trigger hydrateLatestSessionPage or wipe olderPage!
        emit("nexus.session_stream", {
          session: "Drafter",
          agentId: CODEX_LANE.agentId,
          runtimeSessionId: CODEX_LANE.sessionId,
          op: "transcript_updated",
          latestSeq: 541,
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(transcriptCalls).toBe(0);
        expect(ui.sessionStream.getSnapshot(key).rows.has(olderPage[0]!.id!)).toBe(true);
        expect(ui.sessionStream.getSnapshot(key).hasAfter).toBe(true);

        // Now test warm hydrate (hasAfter=false, rows already visible): pact resolves
        // BEFORE observe; must NOT early-paint a partial PACT-only wipe before observe settles!
        const liveWarmRow: NexusStreamRow = {
          id: "live-warm-541",
          occurrenceId: "live-warm-541",
          messageId: "item-warm-541",
          role: "agent",
          text: "Warm live row",
          when: baseTs + 541_000,
          settled: false,
        };
        ui.sessionStream.seed(key, [...newestTail, liveWarmRow], true, 0, {
          canonicalRowIds: newestTail.map((r) => r.id!),
          canonicalContent: newestTail,
          hasBefore: true,
          hasAfter: false,
          beforeCursor: { rowId: "opaque-b501", seq: 501 },
          afterCursor: { rowId: "opaque-a540", seq: 540 },
          headRootId: "file-drafter",
          headRevision: 540,
        });
        const snapshotsSeen: number[] = [];
        const unsub = ui.sessionStream.subscribe(() => {
          snapshotsSeen.push(ui.sessionStream.getSnapshot(key).rows.size);
        });
        const refreshPromise = ui.refreshSessionDelta("Drafter", CODEX_LANE);
        // Let pact.then microtasks flush while observe is still pending.
        await new Promise((r) => setTimeout(r, 10));
        // Zero early-paint wipe while observe is still in flight!
        expect(snapshotsSeen).toHaveLength(0);
        expect(ui.sessionStream.getSnapshot(key).rows.has("live-warm-541")).toBe(true);
        resolveObserve({
          events: [liveWarmRow],
          live: true,
          turnActive: true,
        });
        await refreshPromise;
        unsub();
        expect(ui.sessionStream.getSnapshot(key).rows.has("live-warm-541")).toBe(true);
      } finally {
        release();
        ui.dispose();
      }

      // LensMessageView pinned auto-loadBefore stops when hasAfter=true or canAutoFillBefore=false.
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      );
      const loadBefore = vi.fn(async () => undefined);
      const makeVm = (
        overrides: Partial<NonNullable<LensChatViewModel["pagination"]>>,
      ): LensChatViewModel =>
        ({
          chatId: "drafter-codex",
          sessionId: CODEX_LANE.sessionId,
          messages: [
            {
              id: "m-1",
              kind: "message",
              role: "assistant",
              content: "Dense Codex bubble",
              timestamp: baseTs,
            },
          ],
          rows: [
            {
              id: "m-1",
              kind: "message",
              role: "assistant",
              content: "Dense Codex bubble",
              timestamp: baseTs,
            },
          ],
          toolCalls: [],
          snapshot: null,
          inFlight: false,
          canRewind: false,
          pagination: {
            hasBefore: true,
            loadingBefore: false,
            loadBefore,
            ...overrides,
          },
        }) as unknown as LensChatViewModel;

      const returnToLatest = vi.fn();
      const { unmount } = render(
        <LensMessageView
          viewModel={makeVm({ hasAfter: true, canAutoFillBefore: false, returnToLatest })}
        />,
      );
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
      await new Promise((r) => setTimeout(r, 20));
      expect(loadBefore).not.toHaveBeenCalled();
      expect(returnToLatest).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      logs.restore();
    }
  });

  it("3. 20:03:41 PHT Codex live sample replay: late-settled PACT item at savedRows[13] never pulls preceding live[0..72] into the middle of savedRows or teleports idx 76..83 by -76/-74", async () => {
    const baseTs = 1_797_681_700_000;
    // Build 85 live observe_tail rows:
    // - live[0..72]: older live rows predating the 40-record PACT window
    // - live[73]: nexus-occurrence:revision 1:987b665e (started early in live, settled AFTER idx 76..83 in PACT!)
    // - live[74..75]: older live rows right before idx 76
    // - live[76..83]: matched in PACT at savedRows[0..7]
    // - live[84]: matched in PACT at savedRows[9] (after live[73] at savedRows[8])
    const liveEvents: NexusStreamRow[] = [];
    for (let i = 0; i < 85; i += 1) {
      const ts = baseTs + i * 1000;
      if (i === 73) {
        liveEvents.push({
          id: "nexus-occurrence:v1:987b665e",
          occurrenceId: "nexus-occurrence:v1:987b665e",
          messageId: "nexus-occurrence:v1:987b665e",
          role: "agent",
          text: "",
          tool: { id: "call_987b665e", name: "shell", args: "git status", result: "ok", status: "done" },
          when: ts,
          settled: true,
        });
      } else if (i === 76) {
        liveEvents.push({
          id: "live-76",
          occurrenceId: "live-76",
          messageId: "acp_msg_db40581a",
          role: "agent",
          text: "Reply 76",
          when: ts,
          settled: true,
        });
      } else if (i === 77) {
        liveEvents.push({
          id: "live-77",
          occurrenceId: "live-77",
          messageId: "bus:m_3d4ab5b7",
          role: "operator",
          text: "Prompt 77",
          when: ts,
          settled: true,
        });
      } else if (i >= 78 && i <= 84) {
        liveEvents.push({
          id: `nexus-occurrence:v1:tail-${i}`,
          occurrenceId: `nexus-occurrence:v1:tail-${i}`,
          messageId: `nexus-occurrence:v1:tail-${i}`,
          role: "agent",
          text: `Tail text ${i}`,
          when: ts,
          settled: true,
        });
      } else {
        liveEvents.push({
          id: `nexus-occurrence:v1:pre-${i}`,
          occurrenceId: `nexus-occurrence:v1:pre-${i}`,
          messageId: `nexus-occurrence:v1:pre-${i}`,
          role: "agent",
          text: `Older live ${i}`,
          when: ts,
          settled: true,
        });
      }
    }

    // PACT tail window covers live[76..83], THEN late-completed tool live[73], THEN live[84].
    const pactTail: NexusStreamRow[] = [
      savedHookRow(100, { kind: "text", data: { itemId: "acp_msg_db40581a", text: "Reply 76" } }, baseTs + 76_000, "file-drafter"),
      savedHookRow(101, { kind: "user_input", data: { messageId: "bus:m_3d4ab5b7", text: "Prompt 77" } }, baseTs + 77_000, "file-drafter"),
      ...Array.from({ length: 6 }, (_, offset) => {
        const idx = 78 + offset;
        return savedHookRow(
          102 + offset,
          { kind: "text", data: { occurrenceId: `nexus-occurrence:v1:tail-${idx}`, text: `Tail text ${idx}` } },
          baseTs + idx * 1000,
          "file-drafter",
        );
      }),
      // Late-completed tool call from live[73] lands AFTER idx 83 in PACT!
      savedHookRow(
        108,
        { kind: "tool_call", data: { id: "call_987b665e", tool: "shell", status: "done", input: "git status", content: "ok" } },
        baseTs + 83_500,
        "file-drafter",
        "nexus-occurrence:v1:987b665e",
      ),
      savedHookRow(
        109,
        { kind: "text", data: { occurrenceId: "nexus-occurrence:v1:tail-84", text: "Tail text 84" } },
        baseTs + 84_000,
        "file-drafter",
      ),
    ];

    const { ui } = makeHarness({
      agentName: "Drafter",
      lane: CODEX_LANE,
      harnessKind: "codex",
      onTranscript: () => ({
        mode: "replace",
        events: pactTail,
        has_before: true,
        has_after: false,
        head: { root_id: "file-drafter", revision: 109 },
        cursors: {
          before: { row_id: "opaque-b100", seq: 100 },
          after: { row_id: "opaque-a109", seq: 109 },
        },
      }),
      onObserveTail: () => ({ events: liveEvents, live: true, turnActive: false }),
    });
    await ui.store.refresh();
    const key = ui.sessionLaneKey("Drafter", CODEX_LANE);
    const release = ui.retainSessionObserver("Drafter", CODEX_LANE.sessionId, CODEX_LANE);
    try {
      ui.sessionStream.bindRuntimeSession(key, CODEX_LANE.sessionId);
      // Phase 1: observe_tail arrives first on cold/reattach pane.
      ui.sessionStream.seed(key, liveEvents, false, 0);
      const beforePact = ui.sessionConversationRows("Drafter", "Supervisor", CODEX_LANE);
      const auditor = new SessionOrderAuditor();
      auditor.observe(beforePact, { session: CODEX_LANE.sessionId, viewerId: "main", harness: "codex" });
      const idx76Before = beforePact.findIndex((r) => r.body === "Reply 76");
      expect(idx76Before).toBe(76);

      // Phase 2: PACT tail settles over the 85 live rows.
      ui.sessionStream.seed(key, [...pactTail, ...liveEvents], false, 1, {
        canonicalRowIds: pactTail.map((r) => r.id!),
        canonicalContent: pactTail,
        hasBefore: true,
        hasAfter: false,
        beforeCursor: { rowId: "opaque-b100", seq: 100 },
        afterCursor: { rowId: "opaque-a109", seq: 109 },
        headRootId: "file-drafter",
        headRevision: 109,
        liveRowIds: liveEvents.map((r) => r.id!),
      });
      const afterPact = ui.sessionConversationRows("Drafter", "Supervisor", CODEX_LANE);
      const idx76After = afterPact.findIndex((r) => r.body === "Reply 76");
      const idx77After = afterPact.findIndex((r) => r.body === "Prompt 77");
      const idx0After = afterPact.findIndex((r) => r.body === "Older live 0");
      const idx72After = afterPact.findIndex((r) => r.body === "Older live 72");

      // Older live[0..72] must stay BEFORE Reply 76 (NEVER spliced between idx 83 and idx 84,
      // and Reply 76 must NEVER teleport -76 to index 0!).
      expect(idx0After).toBe(0);
      expect(idx72After).toBe(72);
      expect(idx76After).toBeGreaterThan(idx72After);
      expect(idx77After).toBe(idx76After + 1);
      // Zero duplicate nexus-occurrence:revision 1:* rows after PACT settle.
      expect(afterPact.filter((r) => r.body === "Tail text 78")).toHaveLength(1);
      expect(afterPact.filter((r) => r.body === "Tail text 84")).toHaveLength(1);
    } finally {
      release();
      ui.dispose();
    }
  });

  it("4. invalid_cursor HTTP 400: logs noisy warn, rebases & retries once with fresh cursor silently, sanitizes raw GatewayError, and deduplicates identical error toasts", async () => {
    const logs = captureLogs();
    try {
      const baseTs = 1_797_679_000_000;
      const page1 = Array.from({ length: 40 }, (_, i) =>
        savedHookRow(1 + i, { kind: "text", data: { itemId: `p1-${1 + i}`, text: `Earlier ${1 + i}` } }, baseTs + (1 + i) * 1000, "file-planner"),
      );
      const page2 = Array.from({ length: 40 }, (_, i) =>
        savedHookRow(41 + i, { kind: "text", data: { itemId: `p2-${41 + i}`, text: `Tail ${41 + i}` } }, baseTs + (41 + i) * 1000, "file-planner"),
      );

      const calls: Array<Record<string, unknown>> = [];
      const { ui } = makeHarness({
        agentName: "planner",
        lane: PHONE_REANCHOR_LANE,
        onTranscript: (args) => {
          calls.push(args);
          if (args.anchorRowId === "expired-cursor-41") {
            throw new Error(
              "Gateway saved history unavailable: GatewayError (HTTP 400: invalid_cursor)",
            );
          }
          if (args.anchorRowId === "fresh-cursor-41") {
            return {
              mode: "replace",
              events: page1,
              has_before: false,
              has_after: true,
              head: { root_id: "file-planner", revision: 80 },
              cursors: {
                before: { row_id: "fresh-cursor-1", seq: 1 },
                after: { row_id: "fresh-after-40", seq: 40 },
              },
            };
          }
          return {
            mode: "replace",
            events: page2,
            has_before: true,
            has_after: false,
            head: { root_id: "file-planner", revision: 80 },
            cursors: {
              before: { row_id: "fresh-cursor-41", seq: 41 },
              after: { row_id: "fresh-after-80", seq: 80 },
            },
          };
        },
      });
      await ui.store.refresh();
      const key = ui.sessionLaneKey("planner", PHONE_REANCHOR_LANE);
      const release = ui.retainSessionObserver("planner", PHONE_REANCHOR_LANE.sessionId, PHONE_REANCHOR_LANE);
      const publishedErrors: Array<string | null> = [];
      const unsubErr = ui.subscribeSessionHistory(key, (detail) => publishedErrors.push(detail));
      try {
        ui.sessionStream.bindRuntimeSession(key, PHONE_REANCHOR_LANE.sessionId);
        ui.sessionStream.seed(key, page2, false, 0, {
          canonicalRowIds: page2.map((r) => r.id!),
          canonicalContent: page2,
          hasBefore: true,
          hasAfter: false,
          beforeCursor: { rowId: "expired-cursor-41", seq: 41 },
          afterCursor: { rowId: "fresh-after-80", seq: 80 },
          headRootId: "file-planner",
          headRevision: 80,
        });

        // One loadEarlierSessionPage hits HTTP 400 invalid_cursor -> logs warn -> rebases ->
        // retries once with fresh-cursor-41 -> loads page1 cleanly with ZERO user error!
        await ui.loadEarlierSessionPage("planner", PHONE_REANCHOR_LANE);
        expect(calls.map((c) => c.anchorRowId ?? "syncLatest")).toEqual([
          "expired-cursor-41",
          "syncLatest",
          "fresh-cursor-41",
        ]);
        expect(ui.sessionStream.getSnapshot(key).rows.has(page1[0]!.id!)).toBe(true);
        expect(publishedErrors.filter((e) => e !== null)).toEqual([]);

        logs.flush();
        expect(
          logs.logged.some(
            (e) => e.event === "chat.cursor.invalid_rejected" && e.level === "warn",
          ),
        ).toBe(true);
        expect(logs.logged.some((e) => e.event === "chat.cursor.rebase")).toBe(true);

        // Banner sanitizer never leaks raw GatewayError (HTTP 400: invalid_cursor).
        expect(
          formatLoadErrorBanner(
            "Could not load history for planner",
            "Gateway saved history unavailable: GatewayError (HTTP 400: invalid_cursor)",
          ),
        ).toEqual({
          message: "Could not load history for planner",
          detail: "Saved history could not be loaded right now.",
        });

        // Toast store deduplicates identical active error notices (never shown twice).
        const id1 = toast({ kind: "error", message: "Could not load earlier history." });
        const id2 = toast({ kind: "error", message: "Could not load earlier history." });
        expect(id2).toBe(id1);
        dismissToast(id1);
      } finally {
        unsubErr();
        release();
        ui.dispose();
      }
    } finally {
      logs.restore();
    }
  });

  it("5. Bottom-up visual stability: visible bottom rows never disappear, reshuffle, or rewrite across live -> PACT reconcile -> incremental reload -> upward paging", async () => {
    const baseTs = 1_797_682_000_000;
    const earlier = Array.from({ length: 10 }, (_, i) =>
      savedHookRow(
        1 + i,
        { kind: "text", data: { itemId: `hist-${1 + i}`, text: `History ${1 + i}` } },
        baseTs + (1 + i) * 1000,
        "file-stable",
      ),
    );
    const tail = Array.from({ length: 10 }, (_, i) =>
      savedHookRow(
        11 + i,
        { kind: "text", data: { itemId: `tail-${11 + i}`, text: `Tail ${11 + i}` } },
        baseTs + (11 + i) * 1000,
        "file-stable",
      ),
    );
    const liveRow21: NexusStreamRow = {
      id: "nexus-occurrence:v1:live-21",
      occurrenceId: "nexus-occurrence:v1:live-21",
      messageId: "nexus-occurrence:v1:live-21",
      role: "agent",
      text: "Live reply 21",
      when: baseTs + 21_000,
      settled: true,
    };
    const savedRow21 = savedHookRow(
      21,
      {
        kind: "text",
        data: { occurrenceId: "nexus-occurrence:v1:live-21", text: "Live reply 21" },
      },
      baseTs + 21_000,
      "file-stable",
    );

    const { ui } = makeHarness({
      agentName: "planner",
      lane: PHONE_REANCHOR_LANE,
      onTranscript: (args) => {
        if (args.direction === "after") {
          return {
            mode: "append",
            events: [savedRow21],
            has_before: true,
            has_after: false,
            head: { root_id: "file-stable", revision: 21 },
            cursors: { after: { row_id: "opaque-a21", seq: 21 } },
          };
        }
        if (args.anchorRowId === "opaque-b11") {
          return {
            mode: "replace",
            events: earlier,
            has_before: false,
            has_after: false,
            head: { root_id: "file-stable", revision: 21 },
            cursors: {
              before: { row_id: "opaque-b1", seq: 1 },
              after: { row_id: "opaque-a10", seq: 10 },
            },
          };
        }
        return {
          mode: "replace",
          events: tail,
          has_before: true,
          has_after: false,
          head: { root_id: "file-stable", revision: 20 },
          cursors: {
            before: { row_id: "opaque-b11", seq: 11 },
            after: { row_id: "opaque-a20", seq: 20 },
          },
        };
      },
      onObserveTail: () => ({ events: [liveRow21], live: true, turnActive: false }),
    });
    await ui.store.refresh();
    const key = ui.sessionLaneKey("planner", PHONE_REANCHOR_LANE);
    const release = ui.retainSessionObserver("planner", PHONE_REANCHOR_LANE.sessionId, PHONE_REANCHOR_LANE);
    const visibleTailSnapshots: string[][] = [];
    const expectedTailBodies = [...tail.map((_, i) => `Tail ${11 + i}`), "Live reply 21"];
    try {
      ui.sessionStream.bindRuntimeSession(key, PHONE_REANCHOR_LANE.sessionId);
      // Initial bottom-anchored view: tail (11..20) + live row 21.
      ui.sessionStream.seed(key, [...tail, liveRow21], false, 0, {
        canonicalRowIds: tail.map((r) => r.id!),
        canonicalContent: tail,
        hasBefore: true,
        hasAfter: false,
        beforeCursor: { rowId: "opaque-b11", seq: 11 },
        afterCursor: { rowId: "opaque-a20", seq: 20 },
        headRootId: "file-stable",
        headRevision: 20,
        liveRowIds: [liveRow21.id!],
      });
      const recordBottomTail = () => {
        const bodies = ui
          .sessionConversationRows("planner", "Supervisor", PHONE_REANCHOR_LANE)
          .filter((r) => !r.evidence)
          .map((r) => r.body);
        visibleTailSnapshots.push(bodies.slice(-expectedTailBodies.length));
      };
      recordBottomTail();
      const unsub = ui.sessionStream.subscribe(() => recordBottomTail());

      // Step A: Reconcile live row 21 with PACT via incremental reload.
      await ui.refreshSessionDelta("planner", PHONE_REANCHOR_LANE);

      // Step B: Page older history upward (1..10).
      await ui.loadEarlierSessionPage("planner", PHONE_REANCHOR_LANE);
      unsub();

      // Every single intermediate and final snapshot must preserve the exact
      // bottom-anchored visible rows in identical order (zero flash, zero reshuffle)!
      expect(visibleTailSnapshots.length).toBeGreaterThanOrEqual(3);
      for (const tailSlice of visibleTailSnapshots) {
        expect(tailSlice).toEqual(expectedTailBodies);
      }
      // Older history extended strictly upward above the stable tail.
      const finalBodies = ui
        .sessionConversationRows("planner", "Supervisor", PHONE_REANCHOR_LANE)
        .filter((r) => !r.evidence)
        .map((r) => r.body);
      expect(finalBodies).toEqual([
        ...earlier.map((_, i) => `History ${1 + i}`),
        ...expectedTailBodies,
      ]);
    } finally {
      release();
      ui.dispose();
    }
  });

  it("6. Dense Codex chat settles with a bounded number of history fetches (no runaway loadBefore/tailReset storm)", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const baseTs = 1_797_683_000_000;
    const totalRecords = 600;
    const allRecords = Array.from({ length: totalRecords }, (_, i) => {
      const rev = i + 1;
      // Dense Codex transcript: mostly tool_call / turn_end with sparse visible text bubbles
      if (rev % 20 === 0) {
        return savedHookRow(
          rev,
          { kind: "text", data: { itemId: `cx-text-${rev}`, text: `Codex summary ${rev}` } },
          baseTs + rev * 500,
          "file-codex-dense",
        );
      }
      return savedHookRow(
        rev,
        { kind: "turn_end", data: { reason: "completed" } },
        baseTs + rev * 500,
        "file-codex-dense",
      );
    });

    let transcriptFetches = 0;
    let beforeFetches = 0;
    const { ui, emit } = makeHarness({
      agentName: "Drafter",
      lane: CODEX_LANE,
      harnessKind: "codex",
      onTranscript: (args) => {
        transcriptFetches += 1;
        if (args.direction === "after") {
          return {
            mode: "append",
            events: [],
            has_before: true,
            has_after: false,
            head: { root_id: "file-codex-dense", revision: totalRecords },
            cursors: { after: { row_id: `a-${totalRecords}`, seq: totalRecords } },
          };
        }
        beforeFetches += 1;
        const anchor = typeof args.anchorRowId === "string" ? args.anchorRowId : null;
        const limit = typeof args.limit === "number" ? args.limit : 40;
        const end =
          anchor && args.direction === "before" && anchor.startsWith("b-")
            ? Math.max(0, Number(anchor.slice(2)) - 1)
            : totalRecords;
        const start = Math.max(1, end - limit + 1);
        const slice = allRecords.slice(start - 1, end);
        return {
          mode: "replace",
          events: slice,
          has_before: start > 1,
          has_after: end < totalRecords,
          head: { root_id: "file-codex-dense", revision: totalRecords },
          cursors: {
            before: start > 1 ? { row_id: `b-${start}`, seq: start } : null,
            after: { row_id: `a-${end}`, seq: end },
          },
        };
      },
      onObserveTail: () => ({ events: [], live: true, turnActive: false }),
    });
    await ui.store.refresh();
    const key = ui.sessionLaneKey("Drafter", CODEX_LANE);
    const release = ui.retainSessionObserver("Drafter", CODEX_LANE.sessionId, CODEX_LANE);
    try {
      await ui.bootstrapSession("Drafter", CODEX_LANE.sessionId, true, CODEX_LANE);
      expect(transcriptFetches).toBe(1);

      const buildVm = (): LensChatViewModel => {
        const snap = ui.sessionStream.getSnapshot(key);
        const visible = ui
          .sessionConversationRows("Drafter", "Supervisor", CODEX_LANE)
          .filter((r) => !r.evidence)
          .map((r) => ({
            id: r.key,
            kind: "message" as const,
            role: r.mine ? ("user" as const) : ("assistant" as const),
            content: r.body,
            timestamp: r.when,
          }));
        return {
          chatId: "drafter-codex-dense",
          sessionId: CODEX_LANE.sessionId,
          messages: visible,
          rows: visible,
          toolCalls: [],
          snapshot: null,
          inFlight: false,
          canRewind: false,
          pagination: {
            hasBefore: snap.hasBefore,
            hasAfter: snap.hasAfter,
            canAutoFillBefore:
              !snap.hasAfter && snap.rows.size + 80 <= SESSION_STREAM_ROW_LIMIT,
            loadingBefore: snap.loadingBefore,
            loadBefore: () => ui.loadEarlierSessionPage("Drafter", CODEX_LANE),
          },
        } as unknown as LensChatViewModel;
      };

      const { rerender, unmount } = render(<LensMessageView viewModel={buildVm()} />);
      const scroller = document.querySelector(".lens-copilot__messages") as HTMLElement | null;
      if (scroller) {
        Object.defineProperty(scroller, "clientHeight", { value: 800, configurable: true });
        Object.defineProperty(scroller, "scrollHeight", { value: 240, configurable: true });
        Object.defineProperty(scroller, "scrollTop", { value: 0, writable: true, configurable: true });
      }

      // Drive several animation frames + re-renders + background transcript_updated pushes
      // (simulating the 8.3.65 dense Codex viewport + push cadence).
      for (let cycle = 0; cycle < 6; cycle += 1) {
        await new Promise((r) => requestAnimationFrame(() => r(undefined)));
        await new Promise((r) => setTimeout(r, 10));
        rerender(<LensMessageView viewModel={buildVm()} />);
        emit("nexus.session_stream", {
          session: "Drafter",
          agentId: CODEX_LANE.agentId,
          runtimeSessionId: CODEX_LANE.sessionId,
          op: "transcript_updated",
          latestSeq: totalRecords + cycle + 1,
        });
      }
      await new Promise((r) => setTimeout(r, 20));
      rerender(<LensMessageView viewModel={buildVm()} />);

      // Bounded history fetches: direction="before" pages stay bounded under the
      // row cap without triggering tail eviction or thrash.
      expect(ui.sessionStream.getSnapshot(key).hasAfter).toBe(false);
      expect(ui.sessionStream.getSnapshot(key).rows.size).toBeLessThanOrEqual(
        SESSION_STREAM_ROW_LIMIT,
      );
      expect(beforeFetches).toBeLessThanOrEqual(6);
      expect(transcriptFetches).toBeLessThanOrEqual(12);
      unmount();
    } finally {
      release();
      ui.dispose();
    }
  });

  it("7. PWA short-viewport manual paging: auto-fill stays off when canAutoFillBefore=false, downward swipe (155px) at 800/800px invokes loadBefore once with single-flight guard", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    let resolveLoad!: () => void;
    const loadBefore = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const vm = {
      chatId: "pwa-short-manual-paging",
      sessionId: CODEX_LANE.sessionId,
      messages: [
        {
          id: "m-short-1",
          kind: "message",
          role: "assistant",
          content: "Short dense bubble",
          timestamp: 1_797_684_000_000,
        },
      ],
      rows: [
        {
          id: "m-short-1",
          kind: "message",
          role: "assistant",
          content: "Short dense bubble",
          timestamp: 1_797_684_000_000,
        },
      ],
      toolCalls: [],
      snapshot: null,
      inFlight: false,
      canRewind: false,
      pagination: {
        hasBefore: true,
        hasAfter: false,
        canAutoFillBefore: false,
        loadingBefore: false,
        loadBefore,
      },
    } as unknown as LensChatViewModel;

    const { unmount } = render(<LensMessageView viewModel={vm} />);
    const scroller = document.querySelector(".lens-copilot__messages") as HTMLElement;
    expect(scroller).toBeTruthy();
    Object.defineProperty(scroller, "clientHeight", { value: 800, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { value: 800, configurable: true });
    Object.defineProperty(scroller, "scrollTop", { value: 0, writable: true, configurable: true });

    await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    await new Promise((r) => setTimeout(r, 15));
    // Auto-fill remains blocked when canAutoFillBefore=false.
    expect(loadBefore).toHaveBeenCalledTimes(0);

    // Explicit downward swipe of 155px at scrollTop=0 on 800/800px viewport -> triggers loadBefore once!
    fireEvent.touchStart(scroller, { touches: [{ clientY: 200 }] });
    fireEvent.touchMove(scroller, { touches: [{ clientY: 280 }] });
    fireEvent.touchMove(scroller, { touches: [{ clientY: 355 }] });
    expect(loadBefore).toHaveBeenCalledTimes(1);

    // Second swipe while first loadBefore is still in flight -> single-flight guard blocks duplicate call!
    fireEvent.touchEnd(scroller, { touches: [] });
    fireEvent.touchStart(scroller, { touches: [{ clientY: 200 }] });
    fireEvent.touchMove(scroller, { touches: [{ clientY: 355 }] });
    expect(loadBefore).toHaveBeenCalledTimes(1);
    fireEvent.touchEnd(scroller, { touches: [] });

    // Once first loadBefore finishes, a new explicit gesture (or wheel-up at top) can page again!
    resolveLoad();
    await Promise.resolve();
    await Promise.resolve();
    fireEvent.wheel(scroller, { deltaY: -120 });
    expect(loadBefore).toHaveBeenCalledTimes(2);
    resolveLoad();
    unmount();
  });

  it("keeps A,L,B when the offscreen L retires and reappears without neighbours", () => {
    const base = 1_797_785_146_000;
    const saved = (revision: number) => savedHookRow(
      revision, { kind: "text", data: { text: String(revision) } }, base + revision,
    );
    const A = saved(2);
    const B = saved(3);
    const L: NexusStreamRow = {
      id: "L", role: "agent", text: "overlay", when: base - 10 * 60_000, settled: true,
    };
    // The older prefix is evicted first. A,B remain saved, far above the protected tail.
    const savedRows = [saved(1), A, B, ...Array.from(
      { length: SESSION_STREAM_ROW_LIMIT - 54 }, (_, i) => saved(i + 4),
    )];
    // Fifty newer live rows nobody knows to be saved either: L is one too many of them.
    const newer = Array.from({ length: 50 }, (_, i): NexusStreamRow => (
      { id: `newer-${i}`, role: "agent", text: `newer ${i}`, when: base + 1_000 + i, settled: true }));
    const page = {
      headRootId: "file-root", headRevision: SESSION_STREAM_ROW_LIMIT,
      hasBefore: true, hasAfter: false, beforeCursor: null, afterCursor: null,
      canonicalRowIds: savedRows.map(row => row.id!),
    };
    const ids = (store: NexusSessionStreamStore) =>
      [...store.getSnapshot("lane").rows.keys()].filter(id => id === A.id || id === B.id || id === L.id);
    const retired = () => {
      const store = new NexusSessionStreamStore();
      store.seed("lane", [savedRows[0]!, A, L, B, ...savedRows.slice(3), ...newer], false, 0, page);
      expect(ids(store)).toEqual([A.id, L.id, B.id]);
      const next = saved(SESSION_STREAM_ROW_LIMIT);
      store.appendPage("lane", [next], { ...page, canonicalRowIds: [next.id!] });
      expect(ids(store)).toEqual([A.id, B.id]);
      return store;
    };
    // Replaying the version that retired does not bring it back (no churn).
    const same = retired();
    same.applyBatch([{ op: "upsert" as const, session: "lane", row: { ...L } }], { session: "lane", rowIds: ["L"] });
    same.seed("lane", [{ ...L }], false, same.getSnapshot("lane").revision);
    expect(ids(same)).toEqual([A.id, B.id]);
    // A changed version returns to its old slot.
    const upsert = { op: "upsert" as const, session: "lane", row: { ...L, text: "overlay v2" } };
    const batch = retired();
    batch.applyBatch([upsert], { session: "lane", rowIds: ["L"] });
    expect(ids(batch)).toEqual([A.id, L.id, B.id]);
    const replay = retired();
    replay.seed("lane", [upsert.row], false, replay.getSnapshot("lane").revision);
    expect(ids(replay)).toEqual([A.id, L.id, B.id]);
    const direct = retired();
    direct.apply(upsert);
    expect(ids(direct)).toEqual([A.id, L.id, B.id]);
    const fresh = retired();
    fresh.applyBatch([upsert], { session: "lane", rowIds: [B.id!, "L"] });
    expect(ids(fresh)).toEqual([A.id, B.id, L.id]);
    const replaced = retired();
    replaced.seed("lane", [A, B, L], false, replaced.getSnapshot("lane").revision,
      { ...page, headRootId: "other", canonicalRowIds: [A.id!, B.id!], liveRowIds: ["L"] }, true);
    expect(ids(replaced)).toEqual([A.id, B.id, L.id]);
  });

  it("replays a 16:45:46Z agy front-eviction: never bulk-retires visible rows above bottom tool rows (no 300->136 collapse)", async () => {
    const AGY_LANE: NexusSessionLaneAuthority = {
      agentId: "a_s_prober_agy",
      sessionId: "s_01234567008be3d2610e831a30010f25",
      gatewayUrl: GATEWAY,
    };
    const logs = captureLogs();
    try {
      const { ui } = makeHarness({
        agentName: "prober",
        lane: AGY_LANE,
        onTranscript: () => ({ rows: [], hasBefore: false, hasAfter: false }),
      });
      await ui.store.refresh();
      const key = ui.sessionLaneKey("prober", AGY_LANE);
      const baseTs = 1_797_785_146_000; // T16:45:46Z

      // Construct 300 rows matching worker's live 16:45:46Z agy snapshot (136 saved + 164 live thoughts):
      // - 4 older saved PACT rows at the front (evicted when 4 fresh PACT rows arrive)
      // - 140 off-screen live acp_thought_* rows (11 min older than minKeptSavedWhen)
      // - 112 middle saved PACT rows (when >= baseTs, establishing minKeptSavedWhen = baseTs)
      // - 24 visible live acp_thought_* rows inside the bottom 48 viewport window (7 min older)
      // - 20 bottom saved PACT tool_call rows (when >= baseTs + 2 min)
      const olderSaved: NexusStreamRow[] = Array.from({ length: 4 }, (_, i) =>
        savedHookRow(
          i + 1,
          { kind: "tool_call", data: { id: `old-tool-${i + 1}`, name: "shell", status: "done", args: "{}" } },
          baseTs - 15 * 60_000 + i * 1000,
          "file-prober",
        ),
      );
      const offscreenThoughts: NexusStreamRow[] = Array.from({ length: 140 }, (_, i) => ({
        id: `acp_thought_${1700 + i}`,
        occurrenceId: `acp_thought_${1700 + i}`,
        role: "agent",
        channel: "reasoning",
        text: `Earlier reasoning step ${i}`,
        when: baseTs - 11 * 60_000 + i * 1000,
        settled: true,
      }));
      const middleSavedTools: NexusStreamRow[] = Array.from({ length: 112 }, (_, i) =>
        savedHookRow(
          100 + i,
          { kind: "tool_call", data: { id: `mid-tool-${i}`, name: "shell", status: "done", args: "{}" } },
          baseTs + i * 500,
          "file-prober",
        ),
      );
      const visibleTailThoughts: NexusStreamRow[] = Array.from({ length: 24 }, (_, i) => ({
        id: `acp_thought_${4660 + i}`,
        occurrenceId: `acp_thought_${4660 + i}`,
        role: "agent",
        channel: "reasoning",
        text: `Visible reasoning above tools ${i}`,
        when: baseTs - 7 * 60_000 + i * 1000,
        settled: true,
      }));
      const bottomSavedTools: NexusStreamRow[] = Array.from({ length: 20 }, (_, i) =>
        savedHookRow(
          220 + i,
          { kind: "tool_call", data: { id: `recent-tool-${i}`, name: "shell", status: "done", args: "{}" } },
          baseTs + 120_000 + i * 1000,
          "file-prober",
        ),
      );

      const initial300 = [
        ...olderSaved,
        ...offscreenThoughts,
        ...middleSavedTools,
        ...visibleTailThoughts,
        ...bottomSavedTools,
      ];
      expect(initial300).toHaveLength(SESSION_STREAM_ROW_LIMIT);

      const allSaved = [...olderSaved, ...middleSavedTools, ...bottomSavedTools];
      ui.sessionStream.seed(key, initial300, false, 0, {
        canonicalRowIds: allSaved.map((r) => r.id!),
        canonicalContent: allSaved,
        hasBefore: true,
        hasAfter: false,
        beforeCursor: { rowId: "opaque-prober-b1", seq: 1 },
        afterCursor: { rowId: "opaque-prober-a239", seq: 239 },
        headRootId: "file-prober",
        headRevision: 239,
      });

      // Capture the visible bottom-tail thought rows that sit right above the bottom tool rows.
      const visibleThoughtIds = visibleTailThoughts.map((r) => r.id!);
      const auditor = new SessionOrderAuditor();
      const beforeProjected = ui.sessionConversationRows("prober", "Supervisor", AGY_LANE);
      auditor.observe(beforeProjected, { session: "prober", harness: "agy" });

      // transcript.updated seq=891 appends 4 new saved PACT tool_call rows,
      // front-evicting the 4 older saved rows so minKeptSavedWhen advances to baseTs
      // (making all 164 live thought rows older than minKeptSavedWhen - 5 min).
      const incoming4: NexusStreamRow[] = Array.from({ length: 4 }, (_, i) =>
        savedHookRow(
          240 + i,
          { kind: "tool_call", data: { id: `new-tool-${i}`, name: "shell", status: "done", args: "{}" } },
          baseTs + 180_000 + i * 1000,
          "file-prober",
        ),
      );
      const appended = ui.sessionStream.appendPage(key, incoming4, {
        canonicalRowIds: incoming4.map((r) => r.id!),
        canonicalContent: incoming4,
        hasBefore: true,
        hasAfter: false,
        beforeCursor: { rowId: "opaque-prober-b1", seq: 1 },
        afterCursor: { rowId: "opaque-prober-a243", seq: 243 },
        headRootId: "file-prober",
        headRevision: 243,
      });
      expect(appended).toBe(true);

      const snapAfter = ui.sessionStream.getSnapshot(key);
      // Must NEVER bulk-collapse 300 -> 136 in one frame! At most 16 off-screen rows retired.
      expect(snapAfter.rows.size).toBe(SESSION_STREAM_ROW_LIMIT - 16);
      // Every visible thought row sitting above the bottom tool rows MUST stay present!
      for (const id of visibleThoughtIds) {
        expect(snapAfter.rows.has(id)).toBe(true);
      }
      // Every recent saved tool row MUST stay present and stationary relative to visible thoughts.
      const afterProjected = ui.sessionConversationRows("prober", "Supervisor", AGY_LANE);
      const audit = auditor.observe(afterProjected, { session: "prober", harness: "agy" });
      expect(audit.every((e) => e.stepMovedBy === 0)).toBe(true);

      logs.flush();
      const retireLogs = logs.logged.filter(
        (e) => e.event === "chat.stream.detached_live_retired",
      );
      expect(retireLogs).toHaveLength(1);
      const data = retireLogs[0]!.data as {
        heuristicRetiredCount?: number;
        retiredCount?: number;
        remainingRows?: number;
      };
      expect(data.heuristicRetiredCount).toBe(16);
      expect(data.retiredCount).toBe(16);
      expect(data.remainingRows).toBe(SESSION_STREAM_ROW_LIMIT - 16);

      // Phase 2: even with ZERO off-screen live rows (so heuristic cap is unused),
      // the 24 visible live thoughts inside the bottom 48 viewport window must
      // STILL be 100% protected when front-eviction advances minKeptSavedWhen.
      const TAIL_ONLY_AGY_LANE: NexusSessionLaneAuthority = {
        agentId: "a_s_prober_agy_2",
        sessionId: "s_prober_tail_only_protect",
        gatewayUrl: GATEWAY,
      };
      const key2 = ui.sessionLaneKey("prober-tail-only", TAIL_ONLY_AGY_LANE);
      const olderSaved2: NexusStreamRow[] = Array.from({ length: 4 }, (_, i) =>
        savedHookRow(
          i + 1,
          { kind: "tool_call", data: { id: `old2-tool-${i + 1}`, name: "shell", status: "done", args: "{}" } },
          baseTs - 15 * 60_000 + i * 1000,
          "file-prober-2",
        ),
      );
      const saved252: NexusStreamRow[] = Array.from({ length: 252 }, (_, i) =>
        savedHookRow(
          500 + i,
          { kind: "tool_call", data: { id: `mid2-tool-${i}`, name: "shell", status: "done", args: "{}" } },
          baseTs + i * 200,
          "file-prober-2",
        ),
      );
      const bottomSaved2: NexusStreamRow[] = Array.from({ length: 20 }, (_, i) =>
        savedHookRow(
          760 + i,
          { kind: "tool_call", data: { id: `bot2-tool-${i}`, name: "shell", status: "done", args: "{}" } },
          baseTs + 120_000 + i * 1000,
          "file-prober-2",
        ),
      );
      const incoming4_2: NexusStreamRow[] = Array.from({ length: 4 }, (_, i) =>
        savedHookRow(
          790 + i,
          { kind: "tool_call", data: { id: `new2-tool-${i}`, name: "shell", status: "done", args: "{}" } },
          baseTs + 180_000 + i * 1000,
          "file-prober-2",
        ),
      );
      const tailOnly300 = [
        ...olderSaved2,
        ...saved252,
        ...visibleTailThoughts,
        ...bottomSaved2,
      ];
      expect(tailOnly300).toHaveLength(SESSION_STREAM_ROW_LIMIT);
      const tailOnlySaved = [...olderSaved2, ...saved252, ...bottomSaved2];
      ui.sessionStream.seed(key2, tailOnly300, false, 0, {
        canonicalRowIds: tailOnlySaved.map((r) => r.id!),
        canonicalContent: tailOnlySaved,
        hasBefore: true,
        hasAfter: false,
        beforeCursor: { rowId: "opaque-v2-b1", seq: 1 },
        afterCursor: { rowId: "opaque-v2-a779", seq: 779 },
        headRootId: "file-prober-2",
        headRevision: 779,
      });
      const appended2 = ui.sessionStream.appendPage(key2, incoming4_2, {
        canonicalRowIds: incoming4_2.map((r) => r.id!),
        canonicalContent: incoming4_2,
        hasBefore: true,
        hasAfter: false,
        beforeCursor: { rowId: "opaque-v2-b1", seq: 1 },
        afterCursor: { rowId: "opaque-v2-a793", seq: 793 },
        headRootId: "file-prober-2",
        headRevision: 793,
      });
      expect(appended2).toBe(true);
      const snapTailOnly = ui.sessionStream.getSnapshot(key2);
      expect(snapTailOnly.rows.size).toBe(SESSION_STREAM_ROW_LIMIT);
      for (const id of visibleThoughtIds) {
        expect(snapTailOnly.rows.has(id)).toBe(true);
      }
    } finally {
      logs.restore();
    }
  });
});
