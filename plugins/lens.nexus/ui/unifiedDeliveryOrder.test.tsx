import { describe, expect, it } from "vitest";

import type { NexusConversationRow } from "./chatContract";
import {
  isNexusDeliveryConfirmed,
  nexusConfirmationTier,
} from "./deliveryStatus";
import {
  orderConversationRows,
} from "./conversationOrder";
import { reconcileCachedConversationRows } from "./localChatCache";
import type { RecordingEvidence } from "./recordingEvidence";
import { SessionOutgoingRows } from "./sessionOutgoing";
import { NexusSessionStreamStore } from "./sessionStreamStore";

function pactEvidence(revision: number, ordinal: number, file = "pact_file_1"): RecordingEvidence {
  return {
    kind: "nexus.recording.evidence",
    binding: {
      gateway: "http://127.0.0.1:4100",
      agentId: "a_planner",
      sessionId: "s_planner",
    },
    nativeVersion: {
      fileIdentity: file,
      branchId: "main",
      generation: 1,
      revision,
    },
    entry: {
      revision,
      ordinal,
      recordId: `rec_${revision}_${ordinal}`,
    },
  } as unknown as RecordingEvidence;
}

function makeRow(
  overrides: Partial<NexusConversationRow> & { key: string; body: string; when: number },
): NexusConversationRow {
  return {
    author: "planner",
    authorKind: "agent",
    sessionId: "s_planner",
    mine: false,
    ...overrides,
  };
}

describe("unified delivery confirmation and PACT-first display ordering", () => {
  it("confirms all 6 harnesses through one rule for both proxy and no-proxy transcript JSON paths", () => {
    const harnesses = ["claude", "codex", "antigravity", "opencode", "hermes", "pi"] as const;
    for (const harness of harnesses) {
      const stream = new NexusSessionStreamStore();
      let clock = 10_000;
      const outgoing = new SessionOutgoingRows({ now: () => clock });
      const lane = `lane_${harness}`;

      // 1. Proxy path: confirmedBy = "proxy" clears queued/sending immediately.
      const cidProxy = `cm_${harness}_proxy`;
      outgoing.begin(lane, {
        gateway: "http://127.0.0.1:4100",
        agentId: `a_${harness}`,
        sessionId: `s_${harness}`,
        clientMessageId: cidProxy,
        text: `proxy hello ${harness}`,
        canonical: [],
        isCurrent: () => true,
      });
      stream.applyBatch([
        {
          session: lane,
          op: "queue_snapshot",
          turnActive: true,
          queueSequence: 1,
          queueRevision: 1,
          correlationCurrent: true,
          commands: [
            {
              commandId: `cmd_${harness}_proxy`,
              clientMessageId: cidProxy,
              sessionId: `s_${harness}`,
              text: `proxy hello ${harness}`,
              state: "queued",
              revision: 1,
              sequence: 1,
              createdAt: clock,
              correlationOwned: true,
            },
          ],
        },
        {
          session: lane,
          op: "delivery_status",
          delivery: {
            kind: "input_seen",
            tier: "proxy",
            state: "sent",
            confirmed: true,
            confirmedBy: "proxy",
            nativePosition: { tsMs: clock + 20 },
            clientMessageId: cidProxy,
            ts: clock + 20,
          },
        },
      ]);
      outgoing.observe(stream);
      expect(stream.getSnapshot(lane).queueCommands.size).toBe(0);
      const proxyRows = outgoing.project(lane, [], "Supervisor");
      expect(proxyRows).toHaveLength(1);
      expect(proxyRows[0]?.outgoingStatus).toBe("sent");
      expect(proxyRows[0]?.outgoingTier).toBe("proxy");

      // 2. No-proxy (direct, e.g. Sender's legacy Codex) path: confirmedBy = "transcript"
      // retires the queued command immediately without waiting for proxy input_seen.
      const cidDirect = `cm_${harness}_direct`;
      clock += 100;
      outgoing.begin(lane, {
        gateway: "http://127.0.0.1:4100",
        agentId: `a_${harness}`,
        sessionId: `s_${harness}`,
        clientMessageId: cidDirect,
        text: `direct hello ${harness}`,
        canonical: proxyRows,
        isCurrent: () => true,
      });
      stream.applyBatch([
        {
          session: lane,
          op: "queue_snapshot",
          turnActive: true,
          queueSequence: 2,
          queueRevision: 2,
          correlationCurrent: true,
          commands: [
            {
              commandId: `cmd_${harness}_direct`,
              clientMessageId: cidDirect,
              sessionId: `s_${harness}`,
              text: `direct hello ${harness}`,
              state: "queued",
              revision: 2,
              sequence: 2,
              createdAt: clock,
              correlationOwned: true,
            },
          ],
        },
        {
          session: lane,
          op: "delivery_status",
          delivery: {
            kind: "transcript_seen",
            tier: "transcript",
            state: "sent",
            confirmed: true,
            confirmedBy: "transcript",
            nativePosition: { index: 484, tsMs: clock + 35 },
            clientMessageId: cidDirect,
            ts: clock + 35,
          },
        },
      ]);
      outgoing.observe(stream);
      expect(stream.getSnapshot(lane).queueCommands.size).toBe(0);
      const directRows = outgoing.project(lane, [], "Supervisor");
      expect(directRows).toHaveLength(2);
      expect(directRows[1]?.outgoingStatus).toBe("sent");
      expect(directRows[1]?.outgoingTier).toBe("transcript");
    }
  });

  it("orders PACT-recorded rows strictly by PACT (revision, ordinal) even across cache merges", () => {
    const oldMic1 = makeRow({
      key: "m_mic_1",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      body: "Is there a way to basically monitor my microphone?",
      when: 1000,
      evidence: pactEvidence(10, 0),
    });
    const reply1 = makeRow({
      key: "m_reply_1",
      body: "Yes, we can inspect your audio input path.",
      when: 2000,
      evidence: pactEvidence(11, 0),
    });
    const oldMic2 = makeRow({
      key: "m_mic_2",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      body: "It's coming from my microphone.",
      when: 3000,
      evidence: pactEvidence(12, 0),
    });
    const laterReply = makeRow({
      key: "m_reply_2",
      body: "Got it, checking the mic gain and noise floor now.",
      when: 4000,
      evidence: pactEvidence(13, 0),
    });

    const scrambled = [reply1, laterReply, oldMic1, oldMic2];
    expect(orderConversationRows(scrambled).map((r) => r.key)).toEqual([
      "m_mic_1",
      "m_reply_1",
      "m_mic_2",
      "m_reply_2",
    ]);

    const merged = reconcileCachedConversationRows([reply1, laterReply], [oldMic1, oldMic2], {
      mode: "append",
    });
    expect(merged.map((r) => r.key)).toEqual([
      "m_mic_1",
      "m_reply_1",
      "m_mic_2",
      "m_reply_2",
    ]);
  });

  it("places pre-PACT Nexus-confirmed messages by nativePosition without jumping below later replies", () => {
    const stream = new NexusSessionStreamStore();
    let clock = 1000;
    const outgoing = new SessionOutgoingRows({ now: () => clock });
    const lane = "lane_planner";

    outgoing.begin(lane, {
      gateway: "http://127.0.0.1:4100",
      agentId: "a_planner",
      sessionId: "s_planner",
      clientMessageId: "cm_mic_1",
      text: "Is there a way to basically monitor my microphone?",
      canonical: [],
      isCurrent: () => true,
    });

    // Later replies arrive before the transcript confirmation event lands (clock advances to 5000).
    clock = 5000;
    stream.applyBatch([
      {
        session: lane,
        op: "delivery_status",
        delivery: {
          kind: "transcript_seen",
          tier: "transcript",
          state: "sent",
          confirmed: true,
          confirmedBy: "transcript",
          nativePosition: { index: 10, tsMs: 1200 },
          clientMessageId: "cm_mic_1",
          ts: 1200,
        },
      },
    ]);
    outgoing.observe(stream);

    const canonical: NexusConversationRow[] = [
      makeRow({ key: "r_early", body: "Earlier context", when: 500, evidence: pactEvidence(1, 0) }),
      makeRow({ key: "r_later_1", body: "Later reply 1", when: 3000, evidence: pactEvidence(2, 0) }),
      makeRow({ key: "r_later_2", body: "Later reply 2", when: 4000, evidence: pactEvidence(3, 0) }),
    ];

    const projected = outgoing.project(lane, canonical, "Supervisor");
    expect(projected.map((r) => r.body)).toEqual([
      "Earlier context",
      "Is there a way to basically monitor my microphone?",
      "Later reply 1",
      "Later reply 2",
    ]);

    // Even when a non-evidence echo sits at the bottom (or out of order), nativePosition.tsMs=1200
    // keeps the older message BEFORE the later replies (3000, 4000).
    const misorderedEcho = makeRow({
      key: "echo_mic_1",
      clientMessageId: "cm_mic_1",
      mine: true,
      author: "Supervisor",
      authorKind: "human",
      body: "Is there a way to basically monitor my microphone?",
      when: 4500,
    });
    const projectedWithEcho = outgoing.project(lane, [...canonical, misorderedEcho], "Supervisor");
    expect(projectedWithEcho.map((r) => r.body)).toEqual([
      "Earlier context",
      "Is there a way to basically monitor my microphone?",
      "Later reply 1",
      "Later reply 2",
    ]);
    expect(projectedWithEcho[1]?.when).toBe(1200);
    expect(isNexusDeliveryConfirmed(stream.getSnapshot(lane).deliveryEvents.get("cm_mic_1"))).toBe(
      true,
    );
    expect(nexusConfirmationTier(stream.getSnapshot(lane).deliveryEvents.get("cm_mic_1"))).toBe(
      "transcript",
    );
  });
});
