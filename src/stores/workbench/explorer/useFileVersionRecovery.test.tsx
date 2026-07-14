// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const port = vi.hoisted(() => ({
  listFileVersions: vi.fn(),
  readFileVersion: vi.fn(),
  prepareFileRestore: vi.fn(),
  applyFileRestore: vi.fn(),
}));

vi.mock("@/ports", () => ({ useExplorerPort: () => port }));

import { useFileVersionRecovery, versionCacheKey } from "./useFileVersionRecovery";

const item = {
  ref: { file_id: "file-1", branch_id: "branch-1", revision: 2, record_id: "record-2" },
  ended_at_ns: 1_720_000_000_000_000_000,
  kind: "modified",
  entry_type: "file",
  size_bytes: 12,
  exists: true,
};

describe("useFileVersionRecovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    port.listFileVersions.mockResolvedValue({
      schema: "lens.file_versions.v1",
      session_id: "session-1",
      agent_id: "agent-1",
      scope_id: "scope-1",
      path: "/repo/file.ts",
      available: true,
      items: [item],
      has_before: false,
      before_cursor: null,
      current_checkpoint_id: "record-3",
    });
    port.readFileVersion.mockResolvedValue({
      schema: "lens.file_version_read.v1",
      session_id: "session-1",
      agent_id: "agent-1",
      scope_id: "scope-1",
      path: "/repo/file.ts",
      ref: item.ref,
      exists: true,
      contents: "older text\n",
      lines: 1,
      tokens: 3,
      size_bytes: 11,
      binary: false,
    });
    port.prepareFileRestore.mockResolvedValue({ candidate_id: "candidate-1" });
    port.applyFileRestore.mockResolvedValue({ checkpoint_id: "record-4" });
  });

  it("caches immutable reads by session, agent, scope, path, and checkpoint", async () => {
    const refreshCurrentFile = vi.fn().mockResolvedValue({ path: "/repo/file.ts" });
    const { result } = renderHook(() =>
      useFileVersionRecovery({
        sessionId: "session-1",
        activePath: "/repo/file.ts",
        refreshCurrentFile,
        closeDeletedFile: vi.fn(),
      }),
    );

    await waitFor(() => expect(port.listFileVersions).toHaveBeenCalledTimes(1));
    await act(async () => {
      expect(await result.current.openVersions("/repo/file.ts")).toBe(true);
    });
    await act(async () => { await result.current.selectVersion(item); });
    expect(result.current.panelPath).toBeNull();
    expect(result.current.preview?.file.contents).toBe("older text\n");

    await act(async () => {
      expect(await result.current.openVersions("/repo/file.ts")).toBe(true);
    });
    await act(async () => { await result.current.selectVersion(item); });

    expect(port.readFileVersion).toHaveBeenCalledTimes(1);
    expect(result.current.preview?.file.contents).toBe("older text\n");
    expect(versionCacheKey({
      sessionId: "session-1",
      agentId: "agent-1",
      scopeId: "scope-1",
      path: "/repo/file.ts",
      checkpointId: "record-2",
    })).toContain("session-1\u001fagent-1\u001fscope-1");

    await act(async () => { await result.current.restoreSelected(); });
    expect(port.prepareFileRestore).toHaveBeenCalledWith(
      "session-1",
      "/repo/file.ts",
      item.ref,
    );
    expect(port.applyFileRestore).toHaveBeenCalledWith("session-1", "candidate-1");
    expect(refreshCurrentFile).toHaveBeenCalledWith("/repo/file.ts");
    expect(result.current.preview).toBeNull();
  });
});
