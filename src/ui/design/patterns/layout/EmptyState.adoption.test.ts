import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function source(path: string) {
  return readFileSync(join(root, path), "utf8");
}

describe("EmptyState adoption", () => {
  it("does not keep the chat-history runtime-coupled rival component", () => {
    expect(
      existsSync(join(root, "src/ui/features/chat/history/EmptyState.tsx")),
    ).toBe(false);
  });

  it("folds common hand-rolled empty shells through the shared primitive", () => {
    const checks = [
      ["src/ui/scaffolds/task_list/TaskListSurface.tsx", "<div className=\"lens-scaffold-task-empty\""],
      ["src/ui/scaffolds/internal_notes/InternalNotesSurface.tsx", "<div className=\"lens-scaffold-notes-empty\""],
      ["src/ui/features/app-pages/settings/ArchivedChatsPage.tsx", "<div className=\"lens-settings-empty-row\""],
      ["src/ui/workbench/chrome/CommandPalette.tsx", "<p data-testid=\"palette-empty\" className=\"lens-shell-palette-empty\""],
      ["src/ui/workbench/chrome/SessionSearchOverlay.tsx", "<p className=\"lens-shell-palette-empty\""],
      ["src/ui/workbench/chrome/header/SessionDetailsModal.tsx", "<div className=\"lens-header-session-empty\""],
      ["src/ui/workbench/chrome/header/HeaderScaffoldControls.tsx", "<div className=\"lens-header-notes-empty\""],
      ["src/ui/features/chat/AuxLaneSurface.tsx", "<div className=\"lens-aux-lane-empty\""],
      ["src/ui/features/chat/dock/ChangesDockRow.tsx", "<div className=\"lens-dock-changes-empty\""],
      ["src/ui/features/app-pages/settings/profile/UsedByAgentsSection.tsx", "<div className=\"lens-profile-agents-empty\""],
      ["src/ui/features/app-pages/AgentsPage.tsx", "function EmptyPreview"],
    ] as const;

    for (const [path, pattern] of checks) {
      expect(source(path), `${path} still hand-rolls ${pattern}`).not.toContain(
        pattern,
      );
    }
  });
});
