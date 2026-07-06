import { describe, expect, it } from "vitest";
import type { ToolCallChip } from "@/lib/types";
import {
  artifactKindForPath,
  inferArtifactsFromToolCalls,
} from "./toolCallArtifacts";

function call(overrides: Partial<ToolCallChip>): ToolCallChip {
  return {
    id: "tc",
    kind: "tool_call",
    name: "tool",
    params: {},
    status: "done",
    timestamp: 1000,
    ...overrides,
  };
}

describe("tool-call artifact inference", () => {
  it("stores file write artifacts from tool params", () => {
    const artifacts = inferArtifactsFromToolCalls([
      call({
        id: "write-1",
        name: "file_manager_write",
        params: { file_path: "/repo/internal/brief.md" },
        anchorMessageCount: 38,
        timestamp: 2000,
      }),
    ]);

    expect(artifacts).toEqual([
      {
        id: "artifact:write-1:/repo/internal/brief.md",
        source: "tool_call",
        sourceToolCallId: "write-1",
        sourceToolName: "file_manager_write",
        name: "brief.md",
        kind: "md",
        path: "/repo/internal/brief.md",
        turn: 38,
        createdAtMs: 2000,
      },
    ]);
  });

  it("stores edit artifacts as diffs", () => {
    const artifacts = inferArtifactsFromToolCalls([
      call({
        id: "edit-1",
        name: "Edit",
        params: { path: "/repo/src/App.tsx" },
        result: "Updated /repo/src/App.tsx (+9 -2)",
      }),
    ]);

    expect(artifacts[0]).toMatchObject({
      id: "artifact:edit-1:/repo/src/App.tsx",
      kind: "diff",
      name: "App.tsx",
      path: "/repo/src/App.tsx",
      sub: "+9 -2",
    });
  });

  it("infers shell artifacts only from explicit artifact paths in results", () => {
    const artifacts = inferArtifactsFromToolCalls([
      call({
        id: "shell-1",
        name: "shell_execute",
        params: { command: "node capture.mjs" },
        result: "Saved artifact: /tmp/session-brief.png\n",
      }),
      call({
        id: "shell-2",
        name: "shell_execute",
        params: { command: "rg /tmp" },
        result: "searched /tmp and found no writes",
      }),
    ]);

    expect(artifacts.map((artifact) => artifact.path)).toEqual([
      "/tmp/session-brief.png",
    ]);
    expect(artifacts[0]?.kind).toBe("png");
  });

  it("deduplicates the same path for the same tool call", () => {
    const artifacts = inferArtifactsFromToolCalls([
      call({
        id: "shell-1",
        name: "shell_execute",
        result:
          "Saved artifact: /tmp/session-brief.png\nartifact_path=/tmp/session-brief.png",
      }),
    ]);

    expect(artifacts).toHaveLength(1);
  });

  it("classifies common artifact extensions without changing unknown kinds", () => {
    expect(artifactKindForPath("/tmp/shot.PNG")).toBe("png");
    expect(artifactKindForPath("/tmp/patch.diff")).toBe("diff");
    expect(artifactKindForPath("/tmp/notes.md")).toBe("md");
    expect(artifactKindForPath("/tmp/page.html")).toBe("html");
    expect(artifactKindForPath("/tmp/run.log")).toBe("log");
    expect(artifactKindForPath("/tmp/data.parquet")).toBe("parquet");
  });
});
