import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function source(path: string) {
  return readFileSync(join(root, path), "utf8");
}

describe("FormField adoption", () => {
  it("folds repeated vertical label/control field shells", () => {
    const checks = [
      {
        path: "src/ui/design/patterns/frames/PromptDialog.tsx",
        minUses: 1,
        oldSnippets: [
          '<label className="lens-prompt-dialog-field">',
          '<p className="lens-prompt-dialog-error">{error}</p>',
        ],
      },
      {
        path: "src/ui/scaffolds/task_list/TaskListSurface.tsx",
        minUses: 1,
        oldSnippets: [
          '<label\n        htmlFor="new-task-input"\n        className="lens-scaffold-task-modal-label"',
        ],
      },
      {
        path: "src/ui/features/projects/CreateProjectModal.tsx",
        minUses: 1,
        oldSnippets: [
          '<label className="lens-create-project-field">',
        ],
      },
      {
        path: "src/ui/extensions/action-board/ActionBoardShared.tsx",
        minUses: 1,
        oldSnippets: [
          "export function Field({",
          '<span className="lens-board-field-label">',
        ],
      },
      {
        path: "src/ui/features/app-pages/AgentsPage.tsx",
        minUses: 4,
        oldSnippets: [
          "function Field({",
          '<span className="lens-agents-field-labeltext">{label}</span>',
        ],
      },
    ];

    for (const check of checks) {
      const text = source(check.path);
      const uses = text.match(/<FormField\b/g)?.length ?? 0;
      expect(uses, `${check.path} should use FormField`).toBeGreaterThanOrEqual(
        check.minUses,
      );
      for (const snippet of check.oldSnippets) {
        expect(text, `${check.path} still hand-rolls ${snippet}`).not.toContain(
          snippet,
        );
      }
    }
  });
});
