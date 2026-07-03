import { describe, expect, it } from "vitest";
import {
  codingAgentTabLabel,
  codingFileIsPreviewOnly,
  codingPreviewOnlyReason,
  codingChangeStats,
  codingChangeStatusLabel,
  codingChangeTone,
  codingCodeCommentSlug,
  codingDiffAnchor,
  codingGateStatus,
  codingLanguageLabel,
  codingPathWithinResource,
  codingPlanTasksFromMarkdown,
  codingSessionActionItems,
  codingTreeForResource,
  countModifiedTreeFiles,
  codingRepoResources,
  codingResourceIsReadOnly,
  codingResourcePath,
  codingStringParam,
  codingSurfaceParams,
  codingScaffoldResultFailed,
  codingScaffoldTaskIdFromResult,
  defaultCodingRepoResource,
  hasCodingSaveConflict,
  hasCodingTextSaveConflict,
  parseCodingDiffLines,
  sortCodingChanges,
  toggleCodingPlanTask,
} from "./projectCodingModel";
import type { FileTreeNode } from "@/lib/types";
import type { ProjectResource } from "@/ui/extensions/host";

describe("project coding model", () => {
  it("blocks saves only when the file changed on disk since open", () => {
    expect(
      hasCodingSaveConflict({
        latestContent: "changed",
        latestUpdatedAt: 2,
        loadedUpdatedAt: 1,
        savedContent: "original",
      }),
    ).toBe(true);

    expect(
      hasCodingSaveConflict({
        latestContent: "original",
        latestUpdatedAt: 2,
        loadedUpdatedAt: 1,
        savedContent: "original",
      }),
    ).toBe(false);

    expect(
      hasCodingSaveConflict({
        latestContent: "changed",
        latestUpdatedAt: 1,
        loadedUpdatedAt: 1,
        savedContent: "original",
      }),
    ).toBe(false);
  });

  it("treats truncated or binary reads as preview-only buffers", () => {
    // A truncated buffer written back through file_manager would replace the
    // full file on disk with the preview — saving must be impossible.
    expect(codingFileIsPreviewOnly({ truncated: true, binary: false })).toBe(true);
    expect(codingFileIsPreviewOnly({ truncated: false, binary: true })).toBe(true);
    expect(codingFileIsPreviewOnly({ truncated: false, binary: false })).toBe(false);
    expect(codingFileIsPreviewOnly(null)).toBe(false);
    expect(codingPreviewOnlyReason({ truncated: true })).toMatch(/preview limit/);
    expect(codingPreviewOnlyReason({ binary: true })).toMatch(/Binary/);
  });

  it("selects repo-like resources and prefers a requested or primary repo", () => {
    const resources = [
      resource({ id: "internal", kind: "folder", role: "session_internal" }),
      resource({ id: "support", kind: "folder", role: "supporting" }),
      resource({ id: "primary", role: "primary" }),
    ];

    expect(codingRepoResources(resources).map((item) => item.id)).toEqual([
      "support",
      "primary",
    ]);
    expect(defaultCodingRepoResource(resources)?.id).toBe("primary");
    expect(defaultCodingRepoResource(resources, "support")?.id).toBe("support");
  });

  it("detects read-only trust and normalizes resource paths", () => {
    expect(codingResourceIsReadOnly(resource({ trust_level: "read-only" }))).toBe(true);
    expect(codingResourceIsReadOnly(resource({ trust_level: "trusted" }))).toBe(false);
    expect(
      codingResourcePath(resource({ path: "", uri: "file:///repo/path" })),
    ).toBe("/repo/path");
  });

  it("merges coding surface params so empty contracts do not shadow pane params", () => {
    expect(
      codingSurfaceParams({}, { projectId: "p1", sessionId: "s1" }),
    ).toEqual({
      projectId: "p1",
      sessionId: "s1",
    });
    expect(
      codingSurfaceParams({ sessionId: "s2" }, { projectId: "p1", sessionId: "s1" }),
    ).toEqual({
      projectId: "p1",
      sessionId: "s2",
    });
  });

  it("resolves coding string params from the first non-empty value", () => {
    expect(codingStringParam("", "p1")).toBe("p1");
    expect(codingStringParam(undefined, "p1")).toBe("p1");
    expect(codingStringParam("p2", "p1")).toBe("p2");
  });

  it("scopes a scaffold tree to the selected repo when the repo is present", () => {
    const tree = treeNode({
      name: "workspace",
      path: "/work",
      children: [
        treeNode({ name: "docs", path: "/work/docs", is_dir: true }),
        treeNode({
          name: "repo",
          path: "/work/repo",
          children: [
            treeNode({ name: "src", path: "/work/repo/src", is_dir: true }),
          ],
        }),
      ],
    });

    expect(codingTreeForResource(tree, "/work/repo")?.path).toBe("/work/repo");
    expect(codingTreeForResource(treeNode({ path: "/work/repo/src" }), "/work/repo")?.path).toBe(
      "/work/repo/src",
    );
    expect(codingTreeForResource(tree, "/missing")).toBeNull();
    expect(codingPathWithinResource("/work/repo/src/app.ts", "/work/repo")).toBe(
      true,
    );
    expect(codingPathWithinResource("/work/other/app.ts", "/work/repo")).toBe(false);
  });

  it("counts modified file markers in the visible tree", () => {
    const tree = treeNode({
      children: [
        treeNode({ name: "a.ts", path: "/repo/a.ts", is_dir: false, vcs_status: "M" }),
        treeNode({
          name: "src",
          path: "/repo/src",
          children: [
            treeNode({ name: "b.ts", path: "/repo/src/b.ts", is_dir: false, vcs_status: "??" }),
            treeNode({ name: "c.ts", path: "/repo/src/c.ts", is_dir: false }),
          ],
        }),
      ],
    });

    expect(countModifiedTreeFiles(tree)).toBe(2);
  });

  it("detects text-save conflicts for real files", () => {
    expect(
      hasCodingTextSaveConflict({
        latestContent: "new on disk",
        savedContent: "loaded",
      }),
    ).toBe(true);
    expect(
      hasCodingTextSaveConflict({
        latestContent: "loaded",
        savedContent: "loaded",
      }),
    ).toBe(false);
  });

  it("labels agent-opened tabs from the active session profile", () => {
    expect(
      codingAgentTabLabel({
        activeProfileName: "Fallback profile",
        activeSession: {
          id: "s1",
          agent_name: "Builder agent",
          profile_name: "Builder",
        },
        fallback: "Session title",
        sessionId: "s1",
      }),
    ).toBe("Builder");

    expect(
      codingAgentTabLabel({
        activeProfileName: "Fallback profile",
        activeSession: { id: "other", profile_name: "Other" },
        fallback: "Session title",
        sessionId: "s1",
      }),
    ).toBe("Fallback profile");
  });

  it("formats and sorts git changes for the changes pane", () => {
    const changes = sortCodingChanges([
      { path: "src/changed.ts", status: "M", additions: 2, deletions: 1 },
      { path: "docs/new.md", status: "?", additions: 8, deletions: 0 },
      { path: "src/deleted.ts", status: "D", additions: 0, deletions: 4 },
      { path: "src/conflict.ts", status: "U", additions: 1, deletions: 1 },
    ]);

    expect(changes.map((change) => change.path)).toEqual([
      "src/conflict.ts",
      "docs/new.md",
      "src/changed.ts",
      "src/deleted.ts",
    ]);
    expect(codingChangeStatusLabel("?")).toBe("Untracked");
    expect(codingChangeTone("D")).toBe("delete");
    expect(codingChangeStats(changes[2])).toBe("+2 -1");
  });

  it("parses diff lines and creates stable code-comment anchors", () => {
    const lines = parseCodingDiffLines(
      [
        "diff --git a/src/app.ts b/src/app.ts",
        "@@ -2,2 +2,3 @@",
        " context",
        "-old",
        "+new",
        "\\ No newline at end of file",
        "+another",
      ].join("\n"),
    );

    expect(lines.map((line) => [line.kind, line.oldLine, line.newLine])).toEqual([
      ["meta", null, null],
      ["header", null, null],
      ["context", 2, 2],
      ["delete", 3, null],
      ["add", null, 3],
      ["meta", null, null],
      ["add", null, 4],
    ]);
    expect(codingCodeCommentSlug("src/app.ts")).toMatch(/^code-[a-z0-9]+-src-app-ts$/);
    expect(
      JSON.parse(
        codingDiffAnchor({
          file: "src/app.ts",
          line: 3,
          quote: "+new",
          side: "new",
        }),
      ),
    ).toEqual({
      file: "src/app.ts",
      line: 3,
      quote: "+new",
      side: "new",
    });
  });

  it("extracts scaffold task ids without trusting prose-only success", () => {
    expect(codingScaffoldTaskIdFromResult({ id: "t12" })).toBe("t12");
    expect(codingScaffoldTaskIdFromResult({ task: { taskId: "t2" } })).toBe("t2");
    expect(codingScaffoldTaskIdFromResult({ message: "Added t7: Run tests" })).toBe(
      "t7",
    );
    expect(codingScaffoldTaskIdFromResult({ message: "Added task" })).toBeNull();
    expect(codingScaffoldResultFailed({ success: false, message: "nope" })).toBe(
      true,
    );
    expect(codingScaffoldResultFailed({ success: true })).toBe(false);
  });

  it("extracts and toggles plan checklist tasks", () => {
    const markdown = [
      "# Plan",
      "- [ ] Wire tasks panel",
      "  - [x] Existing task",
      "1. [ ] Numbered task",
    ].join("\n");
    const tasks = codingPlanTasksFromMarkdown(markdown);

    expect(tasks.map((task) => [task.title, task.checked, task.line])).toEqual([
      ["Wire tasks panel", false, 1],
      ["Existing task", true, 2],
      ["Numbered task", false, 3],
    ]);
    expect(toggleCodingPlanTask(markdown, tasks[0])).toContain("- [x] Wire tasks panel");
    expect(toggleCodingPlanTask(markdown, tasks[1])).toContain("  - [ ] Existing task");
  });

  it("selects active action items linked to the coding session", () => {
    const items = [
      { id: "direct", title: "Direct", status: "todo", sessionId: "s1", egregoreProjectId: "p1" },
      { id: "linked", title: "Linked", status: "todo", linkedSessionIds: ["s1"], egregoreProjectId: "p1" },
      { id: "agent", title: "Agent", status: "in_progress", owner: "agent", egregoreProjectId: "p1" },
      { id: "done", title: "Done", status: "done", sessionId: "s1", egregoreProjectId: "p1" },
      { id: "other", title: "Other", status: "todo", sessionId: "s2", egregoreProjectId: "p2" },
    ];

    expect(codingSessionActionItems(items, "s1", "p1").map((item) => item.id)).toEqual([
      "direct",
      "linked",
      "agent",
    ]);
  });

  it("labels editor language and parses recent gate shell commands", () => {
    expect(codingLanguageLabel("/repo/src/App.tsx")).toBe("React TSX");
    expect(codingLanguageLabel("/repo/README.md")).toBe("Markdown");
    expect(codingLanguageLabel("/repo/Makefile")).toBe("Plain text");

    expect(
      codingGateStatus([
        { input: "ls", exit_code: 0 },
        { input: "npm run build", exit_code: 0 },
      ]),
    ).toBe("npm run build passed");
    expect(
      codingGateStatus([
        { input: "npm run test", output: "1 failed", exit_code: 1 },
      ]),
    ).toBe("npm run test failed");
    expect(codingGateStatus([])).toBe("gates not run");
  });
});

function resource(patch: Partial<ProjectResource>): ProjectResource {
  return {
    id: patch.id ?? "repo",
    project_id: "p1",
    kind: patch.kind ?? "repo",
    label: patch.label ?? patch.id ?? "Repo",
    uri: patch.uri ?? "file:///repo",
    path: patch.path ?? "/repo",
    role: patch.role ?? "primary",
    trust_level: patch.trust_level ?? "trusted",
    created_at: 0,
    updated_at: 0,
    metadata: {},
    ...patch,
  };
}

function treeNode(patch: Partial<FileTreeNode> = {}): FileTreeNode {
  return {
    name: patch.name ?? "repo",
    path: patch.path ?? "/repo",
    is_dir: patch.is_dir ?? true,
    children: patch.children,
    vcs_status: patch.vcs_status,
    ...patch,
  };
}
