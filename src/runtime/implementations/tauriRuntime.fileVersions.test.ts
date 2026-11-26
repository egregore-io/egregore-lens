import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => ({
  invokeBackend: vi.fn(async (command: string, args: Record<string, unknown>) => ({ command, args })),
  invokeBackendWithDevFallback: vi.fn(async (options: { command: string; args: Record<string, unknown> }) => ({
    command: options.command,
    args: options.args,
  })),
}));

import { invokeBackend, invokeBackendWithDevFallback } from "../transports/nativeBackend";
import {
  applyFileRestore,
  listFileVersions,
  prepareFileRestore,
  readFileVersion,
  readWorkspaceFile,
  readWorkspaceImageThumbnail,
  type FileVersionRef,
} from "./tauriCommands";

const ref: FileVersionRef = {
  file_id: "file-1",
  branch_id: "main",
  revision: 3,
  record_id: "checkpoint-3",
};

describe("file-version canonical wires", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockClear();
    vi.mocked(invokeBackendWithDevFallback).mockClear();
  });

  it("keeps restore authority server-side and requires explicit confirmation", async () => {
    await listFileVersions("session-1", "/repo/file.ts", { limit: 20 });
    await readFileVersion("session-1", "/repo/file.ts", ref, 2048);
    await prepareFileRestore("session-1", "/repo/file.ts", ref);
    await applyFileRestore("session-1", "candidate-1", true);

    expect(vi.mocked(invokeBackend).mock.calls).toEqual([
      ["sessions.list_file_versions", {
        session_id: "session-1",
        path: "/repo/file.ts",
        cursor: null,
        limit: 20,
      }],
      ["sessions.read_file_version", {
        session_id: "session-1",
        path: "/repo/file.ts",
        ref,
        max_bytes: 2048,
      }],
      ["sessions.prepare_file_restore", {
        session_id: "session-1",
        path: "/repo/file.ts",
        ref,
      }],
      ["sessions.apply_file_restore", {
        session_id: "session-1",
        candidate_id: "candidate-1",
        confirmed: true,
      }],
    ]);
  });

  it("propagates the bounded workspace read limit", async () => {
    await readWorkspaceFile("/repo/file.ts", "/repo", 4096);
    expect(vi.mocked(invokeBackendWithDevFallback)).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "workspace.read_workspace_file",
        args: {
          path: "/repo/file.ts",
          cwd: "/repo",
          max_bytes: 4096,
        },
      }),
    );
  });
  it("binds automatic reads and thumbnails to their captured project and canonical target", async () => {
    await readWorkspaceFile("/repo/ref.txt", null, 8192, null, "/repo/notes.txt", "p1");
    await readWorkspaceImageThumbnail("/repo/ref.png", "/repo/image.png", "p1");
    expect(invokeBackendWithDevFallback).toHaveBeenCalledWith(expect.objectContaining({
      command: "workspace.read_workspace_file",
      args: { path: "/repo/ref.txt", cwd: null, max_bytes: 8192, expected_path: "/repo/notes.txt", preview_project_id: "p1" },
    }));
    expect(invokeBackend).toHaveBeenCalledWith("workspace.read_image_thumbnail", {
      path: "/repo/ref.png", expected_path: "/repo/image.png", preview_project_id: "p1",
    });
  });
});
