// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import {
  beginMovement,
  clearMovements,
} from "@/ui/workbench/routing/panelDragSignals";
import type { PluginContext } from "./plugin-api";
import { NexusUi } from "./runtime";

const gateway = "http://127.0.0.1:9999";
const authority = { agentId: "a_rev_1", sessionId: "s_rev_1", gatewayUrl: gateway };
const target = "planner";
const status = {
  gatewayUrl: gateway,
  localOperatorName: "operator",
  localOperatorProject: "default",
  connected: true,
  configured: true,
  writeAuthenticated: true,
  recordingMode: "gateway",
};

const savedRow = (id: string, text: string, rev: number) => ({
  id,
  occurrenceId: id,
  role: "evidence",
  text,
  when: 1000 + rev,
  settled: true,
  evidence: {
    binding: { gateway, agentId: authority.agentId, sessionId: authority.sessionId },
    recordingId: "rec-1",
    nativeVersion: { fileIdentity: "f-1", branchId: "main", revision: rev },
    kind: "text",
    label: "saved",
    entry: { revision: rev, ordinal: 0, branch_id: "main", record: {} },
  },
});

const instances: NexusUi[] = [];
afterEach(() => {
  clearMovements();
  instances.splice(0).forEach((ui) => ui.dispose());
});

function setup(answer: (verb: string, args: Record<string, unknown>) => unknown) {
  const invoke = vi.fn(async (verb: string, args: Record<string, unknown> = {}) => {
    const val = answer(verb, args);
    if (val !== undefined) return val;
    if (verb === "status") return status;
    if (verb === "members") {
      return {
        members: [{ ...authority, name: target, agent: "claude", presence: "online" }],
      };
    }
    if (verb === "threads") return { threads: [] };
    if (verb === "observe_tail") {
      return { events: [], live: true, turnActive: false, tailUnchanged: true };
    }
    if (verb === "queue_snapshot") return { sessionId: authority.sessionId, commands: [] };
    if (verb === "submission_recovery") {
      return { sessionId: authority.sessionId, sourceGeneration: "g", entries: [], dismissed: [] };
    }
    return {};
  });
  const ui = new NexusUi({
    backend: { invoke },
    events: { on: () => () => {} },
    storage: { get: (_: string, v: unknown) => v },
    fail: vi.fn(),
    chatPlane: createChatPlaneContract(),
  } as unknown as PluginContext);
  instances.push(ui);
  return { ui, invoke };
}

describe("refreshSessionOnReveal smoothness", () => {
  it("skips stream seed and subscriber notifications on an unchanged full-page reveal refresh, and still seeds on content change", async () => {
    let pageEvents = [savedRow("r1", "hello", 1), savedRow("r2", "world", 2)];
    const { ui } = setup((verb) => {
      if (verb === "session_transcript") {
        return {
          mode: "replace",
          events: pageEvents,
          head: { root_id: "f-1", revision: 2 },
          cursors: { before: null, after: { row_id: "r2", seq: 2 } },
        };
      }
    });
    await ui.store.refresh();
    const release = ui.retainSessionObserver(target, authority.sessionId, authority);
    const laneKey = ui.sessionLaneKey(target, authority);
    try {
      await ui.bootstrapSession(target, authority.sessionId, true, authority);
      const revAfterBootstrap = ui.sessionStream.getSnapshot(laneKey).revision;
      let notifications = 0;
      const unsub = ui.sessionStream.subscribeLane(laneKey, () => {
        notifications += 1;
      });
      try {
        ui.refreshSessionOnReveal(target, authority);
        await new Promise((r) => setTimeout(r, 25));
        expect(ui.sessionStream.getSnapshot(laneKey).revision).toBe(revAfterBootstrap);
        expect(notifications).toBe(0);

        // Changing content must still seed and notify.
        pageEvents = [savedRow("r1", "hello", 1), savedRow("r2", "world updated", 2)];
        ui.refreshSessionOnReveal(target, authority);
        await new Promise((r) => setTimeout(r, 25));
        expect(ui.sessionStream.getSnapshot(laneKey).revision).toBeGreaterThan(revAfterBootstrap);
        expect(ui.sessionStream.getSnapshot(laneKey).rows.get("r2")?.text).toBe("world updated");
        expect(notifications).toBeGreaterThan(0);

        // Changing only `when` (same ID/text/revision) must still seed and apply the new timestamp.
        const revBeforeWhen = ui.sessionStream.getSnapshot(laneKey).revision;
        pageEvents = [savedRow("r1", "hello", 1), { ...savedRow("r2", "world updated", 2), when: 3000 }];
        ui.refreshSessionOnReveal(target, authority);
        await new Promise((r) => setTimeout(r, 25));
        expect(ui.sessionStream.getSnapshot(laneKey).revision).toBeGreaterThan(revBeforeWhen);
        expect(ui.sessionStream.getSnapshot(laneKey).rows.get("r2")?.when).toBe(3000);
      } finally {
        unsub();
      }
    } finally {
      release();
    }
  });

  it("defers reveal refresh ingestion until active movement ends and cleans up on dispose", async () => {
    let pageEvents = [savedRow("r1", "initial", 1)];
    const { ui } = setup((verb) => {
      if (verb === "session_transcript") {
        return {
          mode: "replace",
          events: pageEvents,
          head: { root_id: "f-1", revision: pageEvents.length },
          cursors: { before: null, after: { row_id: pageEvents.at(-1)!.id, seq: pageEvents.length } },
        };
      }
    });
    await ui.store.refresh();
    const release = ui.retainSessionObserver(target, authority.sessionId, authority);
    const laneKey = ui.sessionLaneKey(target, authority);
    try {
      await ui.bootstrapSession(target, authority.sessionId, true, authority);
      pageEvents = [savedRow("r1", "initial", 1), savedRow("r2", "new during move", 2)];
      const endMove = beginMovement();
      ui.refreshSessionOnReveal(target, authority);
      await new Promise((r) => setTimeout(r, 25));
      // Still held while movement is active.
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(1);

      // Ending movement flushes the deferred reveal commit.
      endMove();
      await new Promise((r) => setTimeout(r, 25));
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(2);
      expect(ui.sessionStream.getSnapshot(laneKey).rows.get("r2")?.text).toBe("new during move");

      // Ending movement A and starting movement B synchronously must keep holding until B ends.
      pageEvents = [savedRow("r1", "initial", 1), savedRow("r2", "new during move", 2), savedRow("r3", "held across A->B", 3)];
      const endA = beginMovement();
      ui.refreshSessionOnReveal(target, authority);
      await new Promise((r) => setTimeout(r, 25));
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(2);
      endA();
      const endB = beginMovement();
      await new Promise((r) => setTimeout(r, 25));
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(2);
      endB();
      await new Promise((r) => setTimeout(r, 25));
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(3);

      // Disposing while waiting never commits stale rows.
      pageEvents = [savedRow("r1", "initial", 1), savedRow("r2", "new during move", 2), savedRow("r3", "held across A->B", 3), savedRow("r4", "after dispose", 4)];
      const endMove2 = beginMovement();
      ui.refreshSessionOnReveal(target, authority);
      await new Promise((r) => setTimeout(r, 15));
      ui.dispose();
      endMove2();
      await new Promise((r) => setTimeout(r, 25));
      expect(ui.sessionStream.getSnapshot(laneKey).rows.size).toBe(3);
    } finally {
      release();
    }
  });

  it("rechecks movement after the first 50-row MessageChannel yield before validateEvidenceOverlap and reconcile", async () => {
    const fiftyRows = Array.from({ length: 50 }, (_, i) => savedRow(`big-${i + 1}`, `row ${i + 1}`, i + 1));
    let transcriptReturned = false;
    const { ui } = setup((verb) => {
      if (verb === "session_transcript") {
        transcriptReturned = true;
        return {
          mode: "replace",
          events: fiftyRows,
          head: { root_id: "f-1", revision: 50 },
          cursors: { before: null, after: { row_id: "big-50", seq: 50 } },
        };
      }
    });
    await ui.store.refresh();
    const release = ui.retainSessionObserver(target, authority.sessionId, authority);
    try {
      await ui.bootstrapSession(target, authority.sessionId, true, authority);
      const validateSpy = vi.spyOn(
        ui as unknown as { validateEvidenceOverlap: (...args: unknown[]) => void },
        "validateEvidenceOverlap",
      );
      const origMC = globalThis.MessageChannel;
      let hydrateYieldPosts = 0;
      const midYield: { end: (() => void) | null } = { end: null };
      transcriptReturned = false;
      globalThis.MessageChannel = class {
        port1: { onmessage: (() => void) | null; close: () => void } = {
          onmessage: null,
          close: () => {},
        };
        port2 = {
          postMessage: () => {
            if (transcriptReturned && hydrateYieldPosts === 0) {
              hydrateYieldPosts += 1;
              midYield.end = beginMovement();
            } else if (transcriptReturned) {
              hydrateYieldPosts += 1;
            }
            setTimeout(() => this.port1.onmessage?.(), 0);
          },
          close: () => {},
        };
      } as unknown as typeof MessageChannel;
      try {
        ui.refreshSessionOnReveal(target, authority);
        await new Promise((r) => setTimeout(r, 25));
        // Movement started at the first hydrate MessageChannel post must block
        // validation and the second hydrate yield until released.
        expect(validateSpy).not.toHaveBeenCalled();
        const postsWhileMoving = hydrateYieldPosts;

        midYield.end?.();
        await new Promise((r) => setTimeout(r, 25));
        expect(validateSpy).toHaveBeenCalledTimes(1);
        expect(hydrateYieldPosts).toBeGreaterThan(postsWhileMoving);
      } finally {
        globalThis.MessageChannel = origMC;
        midYield.end?.();
      }
    } finally {
      release();
    }
  });
});
