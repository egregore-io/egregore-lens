// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";

const chatPlane = createChatPlaneContract();

function makeRow(overrides: Partial<NexusConversationRow>): NexusConversationRow {
  return {
    key: "row-1",
    author: "Supervisor",
    authorKind: "human",
    mine: true,
    presence: null,
    currentWork: null,
    body: "",
    when: 1765200000000,
    sessionId: "s_auditor",
    tool: null,
    ...overrides,
  };
}

function projectSessionRows(rows: NexusConversationRow[]) {
  return buildNexusChatContract({
    chatPlane,
    mode: "session",
    target: "auditor",
    operatorName: "Supervisor",
    rows,
    inFlight: false,
    onSubmit: async () => {},
  }).core.transcript.rows;
}

describe("injected Nexus system/transport content never renders as an operator bubble", () => {
  it("renders a truncated <nexus-batch>/<nexus> wrapper as a compact system/agent row with its real sender, not an operator bubble", () => {
    const truncated =
      '<pasted_content id="7be1">\n' +
      '<nexus-batch dms="1" thread="0" total="1" receiver="s_auditor">\n' +
      '  <nexus from="NOTIFIER" kind="agent" scope="dm" id="m_2270" target="dm:s_auditor">ready for restart. All work committed';
    const rows = projectSessionRows([makeRow({ key: "trunc-1", body: truncated })]);

    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.kind).toBe("message");
    if (row.kind !== "message") throw new Error("expected message row");
    expect(row.role).toBe("system");
    expect(row.renderKind).toBe("nexus_system_notice");
    expect(row.metadata?.systemNoticeSender).toBe("NOTIFIER");
    expect(row.metadata?.systemNoticeKind).toBe("agent");
  });

  it.each([
    ["stuck-watch", "[stuck-watch] Agent auditor idle for 15m", "stuck-watch"],
    ["pm-notice", "pm-notice: T-1205 waiting on review", "pm-notice"],
    ["review-check-reminder", "[review-check-reminder] Check Checker's queue", "review-check-reminder"],
    ["check-queue", "[check-queue] job bq-1234 finished (rc=0)", "check-queue"],
    ["Script OK", "Script OK", "system"],
    ["Script OK with detail", "[Script OK] health check passed", "system"],
  ])("renders injected %s notice as a system row with its sender, not an operator bubble", (_label, body, expectedSender) => {
    const rows = projectSessionRows([makeRow({ key: `sys-${expectedSender}`, body })]);

    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.kind).toBe("message");
    if (row.kind !== "message") throw new Error("expected message row");
    expect(row.role).toBe("system");
    expect(row.renderKind).toBe("nexus_system_notice");
    expect(row.metadata?.systemNoticeSender).toBe(expectedSender);
  });

  it("renders an injected system notice trailing a canonical nexus-batch as a system row, not an operator bubble", () => {
    const body = [
      '<nexus-batch dms="1" thread="0" total="1" receiver="s_auditor">',
      '  <nexus from="planner" kind="agent" scope="dm" id="m_1">ping</nexus>',
      "</nexus-batch>",
      "",
      "[stuck-watch] Agent auditor idle for 15m",
    ].join("\n");
    const rows = projectSessionRows([makeRow({ key: "mixed-sys", body })]);

    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.kind).toBe("message");
    if (row.kind !== "message") throw new Error("expected message row");
    expect(row.role).toBe("system");
    expect(row.renderKind).toBe("nexus_system_notice");
    expect(row.metadata?.systemNoticeSender).toBe("stuck-watch");
  });

  it("keeps the operator's own typed text as a normal user bubble (even when mentioning system names or tags in prose)", () => {
    const cases = [
      "check if stuck-watch fired on auditor",
      "<nexus-batch> wrappers are showing up as something sent by me",
      "did pm-notice run?",
      "[Image #1]\n\n<nexus-batch> wrappers are showing up as something sent by me",
      '<nexus-batch total="1"> is a tag I saw earlier',
      '[Image #1]\n<nexus from="A" kind="agent">sample</nexus> and also this',
      '<nexus from="A" kind="agent">sample</nexus> and also this',
      '<nexus-batch total="1" receiver="s_target"><nexus from="A" kind="agent">sample</nexus></nexus-batch> and also this',
      '    <nexus from="A" kind="agent">sample</nexus>',
      '\t<nexus from="A" kind="agent">sample</nexus>',
      '[Image #1]\n    <nexus from="A" kind="agent">sample</nexus>',
      '[Image #1]\n\t<nexus from="A" kind="agent">sample</nexus>',
      '    <nexus-batch total="1" receiver="s_target"><nexus from="A" kind="agent">sample</nexus></nexus-batch>',
    ];
    for (const [idx, body] of cases.entries()) {
      const rows = projectSessionRows([makeRow({ key: `supervisor-${idx}`, clientMessageId: `lens:nexus:auditor:typed-${idx}`, body })]);
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.kind).toBe("message");
      if (row.kind !== "message") throw new Error("expected message row");
      expect(row.role).toBe("user");
      expect(row.renderKind).toBeUndefined();
      expect(row.content).toBe(body);
    }

    const pastedIndented =
      '<pasted_content id="p1">\n    <nexus from="A" kind="agent">sample</nexus>\n</pasted_content id="p1">';
    const pastedRows = projectSessionRows([makeRow({ key: "supervisor-pasted-indent", clientMessageId: "lens:nexus:auditor:pasted", body: pastedIndented })]);
    expect(pastedRows).toHaveLength(1);
    const pastedRow = pastedRows[0]!;
    expect(pastedRow.kind).toBe("message");
    if (pastedRow.kind !== "message") throw new Error("expected message row");
    expect(pastedRow.role).toBe("user");
    expect(pastedRow.renderKind).toBeUndefined();
    expect(pastedRow.content).toBe('    <nexus from="A" kind="agent">sample</nexus>');
  });

  it("classifies truncated <nexus-batch> wrappers and image-prefixed truncated batches as system notices", () => {
    const cases: Array<[string, string, string]> = [
      [
        "image-prefixed truncated batch",
        '[Image #1]\n\n<nexus-batch dms="1" thread="0" total="1" receiver="s_target">\n  <nexus from="NOTIFIER" kind="agent" scope="dm" id="m_img1">ready for restart',
        "NOTIFIER",
      ],
      [
        "truncated inner nexus opening tag",
        '<nexus-batch dms="1" thread="0" total="1" receiver="s_target">\n  <nexus from="NOTIFIER" kind="agent" scope="dm" id="m_cut1" tar',
        "NOTIFIER",
      ],
      [
        "opener-only batch with transport attributes",
        '<nexus-batch dms="1" thread="0" total="1" receiver="s_target">',
        "nexus",
      ],
    ];
    for (const [idx, [, body, expectedSender]] of cases.entries()) {
      const rows = projectSessionRows([makeRow({ key: `trunc-batch-${idx}`, body })]);
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.kind).toBe("message");
      if (row.kind !== "message") throw new Error("expected message row");
      expect(row.role).toBe("system");
      expect(row.renderKind).toBe("nexus_system_notice");
      expect(row.metadata?.systemNoticeSender).toBe(expectedSender);
    }
  });

  it("review: a correlated operator submission is not relabeled as an injected system notice", () => {
    const body = "[check-queue] Verify this status before publishing";
    const rows = projectSessionRows([
      makeRow({
        key: "operator-typed-check-queue",
        clientMessageId: "lens:nexus:auditor:typed-1",
        body,
      }),
    ]);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    if (row.kind !== "message") throw new Error("expected message row");
    expect(row.content).toBe(body);
    expect(row.role).toBe("user");
    expect(row.renderKind).toBeUndefined();
  });

  it("keeps an agent's own assistant message ordinary even if it starts with a system prefix", () => {
    const rows = projectSessionRows([
      makeRow({
        key: "agent-1",
        author: "auditor",
        authorKind: "claude",
        mine: false,
        body: "pm-notice: I checked the timer and it is green.",
      }),
    ]);
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row.kind).toBe("message");
    if (row.kind !== "message") throw new Error("expected message row");
    expect(row.role).toBe("assistant");
    expect(row.renderKind).toBeUndefined();
  });

  it("classifies injected system notices even when clientMessageId uses the synthesized nexus_prompt_ prefix", () => {
    const standalone = projectSessionRows([
      makeRow({
        key: "synth-standalone",
        clientMessageId: "nexus_prompt_abc123",
        body: "[check-queue] job bq-99 finished (rc=0)",
      }),
    ]);
    expect(standalone).toHaveLength(1);
    const first = standalone[0]!;
    expect(first.kind).toBe("message");
    if (first.kind !== "message") throw new Error("expected message row");
    expect(first.role).toBe("system");
    expect(first.renderKind).toBe("nexus_system_notice");
    expect(first.metadata?.systemNoticeSender).toBe("check-queue");

    const trailingBatch = projectSessionRows([
      makeRow({
        key: "synth-trailing",
        clientMessageId: "nexus_prompt_def456",
        body: [
          '<nexus-batch dms="1" thread="0" total="1" receiver="s_worker">',
          '  <nexus from="helper" kind="agent" scope="dm" id="m_1">ping</nexus>',
          "</nexus-batch>",
          "",
          "[stuck-watch] Agent worker idle for 15m",
        ].join("\n"),
      }),
    ]);
    expect(trailingBatch).toHaveLength(1);
    const second = trailingBatch[0]!;
    expect(second.kind).toBe("message");
    if (second.kind !== "message") throw new Error("expected message row");
    expect(second.role).toBe("system");
    expect(second.renderKind).toBe("nexus_system_notice");
    expect(second.metadata?.systemNoticeSender).toBe("stuck-watch");

    const prose = projectSessionRows([
      makeRow({
        key: "synth-prose",
        clientMessageId: "nexus_prompt_ghi789",
        body: "check if stuck-watch fired on worker",
      }),
    ]);
    expect(prose).toHaveLength(1);
    const third = prose[0]!;
    expect(third.kind).toBe("message");
    if (third.kind !== "message") throw new Error("expected message row");
    expect(third.role).toBe("user");
    expect(third.renderKind).toBeUndefined();
  });
});
