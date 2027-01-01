// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { parseBridgeHistoryBlock } from "./bridgeHistory";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import {
  CompactionTranscriptMarker,
  NEXUS_COMPACTION_KIND,
} from "./components/CompactionTranscriptMarker";

const SENTINEL = "*Context compacted to fit the model's context window.*";

function codexRow(
  overrides: Partial<NexusConversationRow> = {},
): NexusConversationRow {
  return {
    key: "r-codex-1",
    author: "codex-worker",
    authorKind: "codex",
    sessionId: "s_helper62bf84703443ea5c3735b4d47300d",
    mine: false,
    when: Date.UTC(2026, 11, 16, 4, 47, 7),
    body: "",
    ...overrides,
  };
}

function projectRows(
  rows: readonly NexusConversationRow[],
  mode: "session" | "thread" | "dm" = "session",
) {
  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(),
    mode,
    target: "codex-worker",
    operatorName: "Principal",
    rows,
    inFlight: false,
    onSubmit: async () => {},
  });
  return contract.core.transcript.rows;
}

describe("headless Codex compaction divider", () => {
  afterEach(() => {
    cleanup();
  });

  it("opens a saved native summary only on demand and never marks a clear as success", () => {
    const block = { blockId: "compact", type: "compaction", source: "agy-native", operationId: "op",
      finished: true, phase: "ended", summary: "Continue with the held task" };
    const compaction = parseBridgeHistoryBlock(block)?.compaction;
    const [row] = projectRows([codexRow({ channel: "compaction", compaction })]);
    if (row?.kind !== "message") throw new Error("missing marker");
    render(<CompactionTranscriptMarker role={row.role} content={row.content} metadata={row.metadata} />);
    const details = screen.getByText(block.summary).closest("details")!;
    expect(details.open).toBe(false);
    details.querySelector("summary")!.click();
    expect(details.open).toBe(true);
    expect(parseBridgeHistoryBlock({ ...block, phase: "cleared" })?.compaction).toBeFalsy();
  });

  it("renders structured codex-acp auto and manual compaction rows as divider chips", () => {
    const autoRows = projectRows([
      codexRow({
        key: "compaction:codex-acp:op-auto",
        channel: "compaction",
        compaction: {
          operationId: "op-auto",
          phase: "ended",
          source: "codex-acp",
          trigger: "auto",
          endedAt: Date.UTC(2026, 11, 16, 4, 47, 7),
        },
      }),
    ]);
    expect(autoRows).toHaveLength(1);
    const autoRow = autoRows[0]!;
    expect(autoRow.kind).toBe("message");
    if (autoRow.kind !== "message") throw new Error("expected message row");
    expect(autoRow.renderKind).toBe(NEXUS_COMPACTION_KIND);

    render(
      <CompactionTranscriptMarker
        role={autoRow.role}
        content={autoRow.content}
        metadata={autoRow.metadata}
      />,
    );
    const marker = screen.getByTestId("nexus-compaction-marker");
    expect(marker.getAttribute("data-state")).toBe("done");
    expect(marker.textContent).toContain("Context compacted");
    expect(marker.textContent).toContain("auto");
    cleanup();

    const manualRows = projectRows([
      codexRow({
        key: "compaction:codex-acp:op-manual",
        channel: "compaction",
        compaction: {
          operationId: "op-manual",
          phase: "ended",
          source: "codex-acp",
          trigger: "manual",
          startedAt: Date.UTC(2026, 11, 16, 4, 46, 2),
          endedAt: Date.UTC(2026, 11, 16, 4, 47, 7),
          durationMs: 65_000,
        },
      }),
    ]);
    const manualRow = manualRows[0]!;
    expect(manualRow.kind).toBe("message");
    if (manualRow.kind !== "message") throw new Error("expected message row");
    expect(manualRow.renderKind).toBe(NEXUS_COMPACTION_KIND);

    render(
      <CompactionTranscriptMarker
        role={manualRow.role}
        content={manualRow.content}
        metadata={manualRow.metadata}
      />,
    );
    const manualMarker = screen.getByTestId("nexus-compaction-marker");
    expect(manualMarker.textContent).toContain("/compact");
    expect(manualMarker.textContent).toContain("Context compacted");
  });

  it("splits legacy coalesced Codex ACP compaction sentinel + reply into divider and assistant text", () => {
    const reply =
      "I'll give each phase its own checklist and subtasks. The builder will verify each one.";
    const projected = projectRows([
      codexRow({
        key: "msg-coalesced",
        body: `${SENTINEL}\n\n${reply}`,
      }),
    ]);

    expect(projected).toHaveLength(2);
    const [divider, text] = projected;
    expect(divider?.kind).toBe("message");
    expect(text?.kind).toBe("message");
    if (divider?.kind !== "message" || text?.kind !== "message") {
      throw new Error("expected two message rows");
    }
    expect(divider.renderKind).toBe(NEXUS_COMPACTION_KIND);
    expect(divider.role).toBe("system");
    expect(divider.metadata?.compaction).toEqual(
      expect.objectContaining({
        phase: "ended",
        source: "codex-acp",
        trigger: "auto",
      }),
    );
    expect(text.id).toBe("msg-coalesced");
    expect(text.role).toBe("assistant");
    expect(text.renderKind).toBeUndefined();
    expect(text.content).toBe(reply);
    expect(text.content).not.toContain("Context compacted");
  });

  it("converts standalone and back-to-back duplicate legacy Codex sentinels into one divider", () => {
    const projected = projectRows([
      codexRow({
        key: "msg-standalone",
        body: `${SENTINEL}\n\n${SENTINEL}\n\n`,
      }),
    ]);

    expect(projected).toHaveLength(1);
    const row = projected[0]!;
    expect(row.kind).toBe("message");
    if (row.kind !== "message") throw new Error("expected message row");
    expect(row.renderKind).toBe(NEXUS_COMPACTION_KIND);
    expect(row.id).toBe("msg-standalone");
  });

  it("does not duplicate a divider when an explicit compaction row already precedes a legacy sentinel", () => {
    const projected = projectRows([
      codexRow({
        key: "compaction:codex-acp:op-1",
        channel: "compaction",
        compaction: {
          operationId: "op-1",
          phase: "ended",
          source: "codex-acp",
          trigger: "auto",
          endedAt: Date.UTC(2026, 11, 16, 4, 47, 7),
        },
      }),
      codexRow({
        key: "msg-after",
        body: `${SENTINEL}\n\nClean reply.`,
      }),
    ]);

    expect(projected).toHaveLength(2);
    const [divider, text] = projected;
    if (divider?.kind !== "message" || text?.kind !== "message") {
      throw new Error("expected message rows");
    }
    expect(divider.renderKind).toBe(NEXUS_COMPACTION_KIND);
    expect(text.content).toBe("Clean reply.");
  });

  it("leaves non-Codex rows, thread/DM rows, fenced code blocks, and inline prose untouched", () => {
    const claude = projectRows([
      codexRow({ key: "claude-1", authorKind: "claude", body: SENTINEL }),
    ]);
    expect(claude).toHaveLength(1);
    expect(claude[0]?.kind === "message" && claude[0].renderKind).toBeUndefined();

    const thread = projectRows(
      [codexRow({ key: "thread-1", body: SENTINEL })],
      "thread",
    );
    expect(
      thread.some((r) => r.kind === "message" && r.renderKind === NEXUS_COMPACTION_KIND),
    ).toBe(false);

    const fenced = projectRows([
      codexRow({ key: "fence-1", body: `\`\`\`md\n${SENTINEL}\n\`\`\`` }),
    ]);
    expect(fenced).toHaveLength(1);
    expect(fenced[0]?.kind === "message" && fenced[0].renderKind).toBeUndefined();

    const prose = projectRows([
      codexRow({ key: "prose-1", body: `The log showed ${SENTINEL} earlier.` }),
    ]);
    expect(prose).toHaveLength(1);
    expect(prose[0]?.kind === "message" && prose[0].renderKind).toBeUndefined();
  });
});
