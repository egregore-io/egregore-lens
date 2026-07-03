import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { emptyToolLayoutState } from "./toolLayoutHelpers";
import { renderCodexTurn } from "./CodexTurnRenderer";

function renderEmptyTurn(booting: boolean) {
  return renderToStaticMarkup(
    renderCodexTurn({
      assistantMarkdownComponents: undefined,
      assistantMarkdownTransform: undefined,
      branchDisabled: false,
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
      rewindDisabled: false,
      rewindDisabledReason: undefined,
      toolLayout: emptyToolLayoutState(),
      turn: { key: "empty", kind: "empty", booting },
    }),
  );
}

describe("renderCodexTurn empty transcript", () => {
  it("uses the shared context-free EmptyState primitive", () => {
    const html = renderEmptyTurn(false);

    expect(html).toContain("lens-empty-state");
    expect(html).toContain("Start with an instruction.");
    expect(html).not.toContain("lens-history-empty");
  });

  it("keeps booting copy on the shared empty state shell", () => {
    const html = renderEmptyTurn(true);

    expect(html).toContain("lens-empty-state");
    expect(html).toContain("Starting the session runtime...");
  });
});
