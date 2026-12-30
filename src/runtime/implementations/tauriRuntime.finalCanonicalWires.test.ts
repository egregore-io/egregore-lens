import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => {
  const invokeBackend = vi.fn(async (command: string, args: Record<string, unknown>) => ({
    args,
    command,
    css: "",
    snippets: [],
    themes: [],
  }));
  return {
    hasBackendBridge: vi.fn(() => true),
    invokeBackend,
    invokeBackendWithDevFallback: vi.fn(
      async (options: { command: string; args?: Record<string, unknown> }) =>
        invokeBackend(options.command, options.args ?? {}),
    ),
  };
});

import { invokeBackend } from "../transports/nativeBackend";
import {
  beginBinaryWorkspaceFileEdit,
  beginWorkspaceFileEdit,
  discardBinaryWorkspaceFileEdit,
  exportConversation,
  getContext,
  getContextExplorerSnapshot,
  getDisplayWindow,
  hydratePactViewport,
  indexDisplayShape,
  listRewindSnapshots,
  openDefaultApplication,
  openExternalEditor,
  readWorkspaceFile,
  readWorkspaceTree,
  recordLayoutMeasurements,
  saveBinaryWorkspaceFileEdit,
  saveWorkspaceFileEdit,
  createWorkspaceFile,
  renameWorkspaceFile,
  readFileRecords,
} from "./tauriCommands";
import {
  getSubscriptionUsage,
  listThemes,
  readSnippetCss,
  readThemeLook,
} from "./tauriDomains";

describe("final runtime canonical wire names", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
  });

  it("uses canonical workspace wire names", async () => {
    await exportConversation("hello", "conversation.txt");
    await readWorkspaceFile("/repo/README.md", "/repo");
    await readWorkspaceTree("/repo", { cwd: "/repo", maxDepth: 2, maxItems: 20 });
    await openExternalEditor("/repo/README.md", "/repo", "code");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "workspace.export_conversation",
      "workspace.read_workspace_file",
      "workspace.read_workspace_tree",
      "workspace.open_external_editor",
    ]);
  });

  it("edits a workspace file through the canonical session-independent door", async () => {
    await beginWorkspaceFileEdit("/notes/notes.md", "visit-1");
    await saveWorkspaceFileEdit({
      grantId: "grant-1",
      path: "/notes/notes.md",
      content: "after",
      actionId: "action-1",
      visitId: "visit-1",
    });

    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["workspace.begin_file_edit", { path: "/notes/notes.md", cwd: null, visit_id: "visit-1" }],
      [
        "workspace.save_file_edit",
        {
          grant_id: "grant-1",
          path: "/notes/notes.md",
          content: "after",
          action_id: "action-1",
          confirmed: true,
          visit_id: "visit-1",
        },
      ],
    ]);
  });

  it("creates and renames a file through the workspace doors", async () => {
    await createWorkspaceFile("/notes", "new.md");
    await readFileRecords("/notes/new.md");
    await renameWorkspaceFile("/notes/new.md", "plan.md");

    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["workspace.create_workspace_file", { folder: "/notes", name: "new.md" }],
      ["workspace.read_file_records", { path: "/notes/new.md" }],
      ["workspace.rename_workspace_file", { path: "/notes/new.md", name: "plan.md" }],
    ]);
  });

  it("edits a binary workspace file through the canonical C30 binary door", async () => {
    await beginBinaryWorkspaceFileEdit("/decks/demo.pptx", "visit-2");
    await saveBinaryWorkspaceFileEdit({
      grantId: "bgrant-1",
      path: "/decks/demo.pptx",
      stagedPath: "/tmp/staged.pptx",
      actionId: "baction-1",
      visitId: "visit-2",
    });
    await discardBinaryWorkspaceFileEdit("bgrant-1", "visit-2");

    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      [
        "workspace.begin_staged_binary_file_edit",
        { path: "/decks/demo.pptx", cwd: null, visit_id: "visit-2" },
      ],
      [
        "workspace.save_staged_binary_file_edit",
        {
          grant_id: "bgrant-1",
          path: "/decks/demo.pptx",
          staged_path: "/tmp/staged.pptx",
          action_id: "baction-1",
          confirmed: true,
          visit_id: "visit-2",
        },
      ],
      [
        "workspace.discard_binary_file_edit",
        { grant_id: "bgrant-1", visit_id: "visit-2" },
      ],
    ]);
  });

  it("requests the OS default application through the canonical workspace opener when Electron openPath is absent", async () => {
    await openDefaultApplication("/repo/report.pdf", "/repo");

    expect(vi.mocked(invokeBackend)).toHaveBeenCalledWith(
      "workspace.open_external_editor",
      {
        command: null,
        cwd: "/repo",
        path: "/repo/report.pdf",
        use_default_application: true,
      },
    );
  });

  it("routes local files to Electron openPath and http(s) URLs to Electron openExternal", async () => {
    const openPath = vi.fn(async (filePath: string) => ({ ok: true, path: filePath }));
    const openExternal = vi.fn(async () => ({ ok: true }));
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { lensElectron: { openPath, openExternal } };
    try {
      const fileResult = await openDefaultApplication("notes/handoff.md", "/repo");
      expect(openPath).toHaveBeenCalledWith("/repo/notes/handoff.md");
      expect(fileResult).toMatchObject({ ok: true, target: "/repo/notes/handoff.md" });

      const webResult = await openDefaultApplication("https://example.com/docs");
      expect(openExternal).toHaveBeenCalledWith("https://example.com/docs");
      expect(webResult).toMatchObject({ ok: true, target: "https://example.com/docs" });
      expect(vi.mocked(invokeBackend)).not.toHaveBeenCalled();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it("uses canonical display_shape wire names", async () => {
    await indexDisplayShape("session-1", { pact_head_id: "head-1", force: true });
    await getDisplayWindow("session-1", { visible_limit: 10 });
    await hydratePactViewport("^ah", { session_id: "session-1", shape_revision: "rev-1" });
    await recordLayoutMeasurements("session-1", "main", []);

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "display_shape.index",
      "display_shape.window",
      "display_shape.hydrate",
      "display_shape.measure",
    ]);
  });

  it("uses canonical context wire names", async () => {
    await getContext("session-1");
    await getContextExplorerSnapshot("current", "session-1");
    await listRewindSnapshots("session-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "context.live",
      "context.snapshot",
      "context.rewinds",
    ]);
  });

  it("uses canonical themes wire names", async () => {
    await listThemes();
    await readThemeLook("theme-1", null);
    await readSnippetCss("snippet-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "themes.discover",
      "themes.read_look",
      "themes.read_snippet",
    ]);
  });

  it("uses the canonical usage wire name", async () => {
    await getSubscriptionUsage("claude-code:haiku");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "usage.get_subscription_usage",
    ]);
  });
});
