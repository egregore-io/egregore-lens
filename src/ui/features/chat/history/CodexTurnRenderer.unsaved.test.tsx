import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { emptyToolLayoutState } from "./toolLayoutHelpers";
import { renderCodexTurn, UNSAVED_HISTORY_GRACE_MS } from "./CodexTurnRenderer";
import type { CodexTurn } from "./types";

function renderMessageTurn(turn: CodexTurn): string {
  return renderToStaticMarkup(
    renderCodexTurn({
      assistantMarkdownComponents: undefined,
      assistantMarkdownTransform: undefined,
      branchDisabled: true,
      branchDisabledReason: undefined,
      contentWidth: 720,
      minimizedAuxiliaryRows: new Set(),
      onAuxiliaryMinimizedChange: vi.fn(),
      onBranchFromMessage: vi.fn(),
      onEditFromMessage: vi.fn(),
      onInspectAuxiliary: vi.fn(),
      onToolCallOpenChange: vi.fn(),
      onToolCallRawChange: vi.fn(),
      onToolGroupOpenChange: vi.fn(),
      onUndoFromMessage: vi.fn(),
      panelDragging: false,
      rewindDisabled: true,
      rewindDisabledReason: undefined,
      toolLayout: emptyToolLayoutState(),
      turn,
    }),
  );
}

describe("renderCodexTurn unsaved-history quiet mark", () => {
  it("hides the unsaved mark within the 10-second grace window and never shows it on user rows", () => {
    const now = Date.now();
    const html = renderMessageTurn({
      key: "turn_recent",
      kind: "turn",
      items: [
        {
          kind: "message",
          key: "u1",
          messageOrdinal: 0,
          streaming: false,
          item: {
            kind: "message",
            id: "u1",
            role: "user",
            content: "Hello",
            timestamp: now - 30_000,
            metadata: {
              bridgeUnsaved: true,
              turnEnded: true,
              bridgeFinalizedAt: now - 30_000,
            },
          },
        },
        {
          kind: "message",
          key: "a1",
          messageOrdinal: 1,
          streaming: false,
          item: {
            kind: "message",
            id: "a1",
            role: "assistant",
            content: "Hi there.",
            timestamp: now - 500,
            metadata: {
              bridgeUnsaved: true,
              turnEnded: true,
              bridgeFinalizedAt: now - 500,
            },
          },
        },
      ],
    });

    expect(html).not.toContain("data-bridge-unsaved");
    expect(html).not.toContain("Not saved to history yet");
  });

  it("renders a single quiet unsaved mark once an ended assistant row exceeds the 10-second grace window", () => {
    const now = Date.now();
    const html = renderMessageTurn({
      key: "turn_stale",
      kind: "turn",
      items: [
        {
          kind: "message",
          key: "u2",
          messageOrdinal: 0,
          streaming: false,
          item: {
            kind: "message",
            id: "u2",
            role: "user",
            content: "Hello",
            timestamp: now - UNSAVED_HISTORY_GRACE_MS - 5_000,
            metadata: {
              bridgeUnsaved: true,
              turnEnded: true,
              bridgeFinalizedAt: now - UNSAVED_HISTORY_GRACE_MS - 5_000,
            },
          },
        },
        {
          kind: "message",
          key: "a2",
          messageOrdinal: 1,
          streaming: false,
          item: {
            kind: "message",
            id: "a2",
            role: "assistant",
            content: "Still waiting on history.",
            timestamp: now - UNSAVED_HISTORY_GRACE_MS - 5_000,
            metadata: {
              bridgeUnsaved: true,
              turnEnded: true,
              bridgeFinalizedAt: now - UNSAVED_HISTORY_GRACE_MS - 5_000,
            },
          },
        },
      ],
    });

    const matches = html.match(/data-bridge-unsaved="true"/g) ?? [];
    expect(matches).toHaveLength(1);
    expect(html).toContain("Not saved to history yet");
  });
});
