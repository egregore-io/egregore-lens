import { describe, expect, it, vi } from "vitest";
import type { SessionBriefContract } from "@/ui/features/sessionBrief";
import {
  latestArtifactsFromStream,
  overlayLatestArtifacts,
} from "./liveArtifacts";
import type { NexusStreamRow } from "./sessionStreamStore";

const open = vi.fn();

function row(
  when: number,
  role: string,
  tool?: NexusStreamRow["tool"],
): NexusStreamRow {
  return { id: `row-${when}`, role, when, text: "", tool };
}

function artifact(id: string, path: string, recency: "latest" | "earlier") {
  return {
    id,
    name: path.split("/").at(-1)!,
    kind: "diff",
    recency,
    actions: { primary: "open" as const, revealPath: path },
  };
}

function canonical(): SessionBriefContract["drilldown"] {
  return {
    latestAt: 10,
    latest: [artifact("old-latest", "src/old.ts", "latest")],
    history: {
      initial: [
        {
          id: "earlier",
          label: "Earlier",
          artifacts: [artifact("history", "src/history.ts", "earlier")],
        },
      ],
      total: 2,
    },
    search: async () => [artifact("old-latest", "src/old.ts", "latest")],
  };
}

describe("Codex-style latest artifact projection", () => {
  it("projects only file tools after the newest operator input", () => {
    const artifacts = latestArtifactsFromStream(
      [
        row(1, "operator"),
        row(2, "tool", {
          id: "old",
          name: "write_file",
          status: "done",
          args: '{"file_path":"src/old.ts"}',
          result: "",
        }),
        row(3, "operator"),
        row(4, "tool", {
          id: "readme",
          name: "functions.write_file",
          status: "running",
          args: '{}{"filePath":"docs/README.md"}',
          result: "",
        }),
        row(5, "tool", {
          id: "shell",
          name: "exec_command",
          status: "done",
          args: '{"cmd":"touch ignored.txt"}',
          result: "",
        }),
      ],
      open,
    );

    expect(artifacts).toEqual([
      expect.objectContaining({
        name: "README.md",
        kind: "md",
        recency: "latest",
        createdAt: 4,
        sub: "write",
      }),
    ]);
  });

  it("extracts explicit apply_patch file headers and dedupes repeat edits", () => {
    const artifacts = latestArtifactsFromStream(
      [
        row(1, "user"),
        row(2, "tool", {
          id: "patch",
          name: "functions.apply_patch",
          status: "done",
          args: JSON.stringify({
            patch:
              "*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: src/b.ts\n*** End Patch",
          }),
          result: "",
        }),
        row(3, "tool", {
          id: "edit-again",
          name: "edit",
          status: "done",
          args: '{"path":"src/a.ts"}',
          result: "",
        }),
      ],
      open,
    );

    expect(artifacts.map((item) => item.name)).toEqual(["a.ts", "b.ts"]);
    expect(artifacts.every((item) => item.kind === "diff")).toBe(true);
  });

  it("uses the active turn as Latest and moves the prior sealed turn to Earlier", async () => {
    const live = [
      {
        ...artifact("live", "src/live.ts", "latest"),
        createdAt: 20,
      },
    ];
    const projected = overlayLatestArtifacts(canonical(), live, true);

    expect(projected.latest.map((item) => item.name)).toEqual(["live.ts"]);
    expect(projected.history.initial[0]?.artifacts.map((item) => item.name)).toEqual([
      "old.ts",
      "history.ts",
    ]);
    expect(projected.history.total).toBe(3);
    expect(await projected.search("old")).toEqual([
      expect.objectContaining({ name: "old.ts", recency: "earlier" }),
    ]);
  });

  it("keeps an empty active Latest honest before its first file tool", () => {
    const projected = overlayLatestArtifacts(canonical(), [], true);

    expect(projected.latest).toEqual([]);
    expect(projected.history.initial[0]?.artifacts[0]?.name).toBe("old.ts");
  });

  it("reconciles the settled WebStream overlay without duplicating PACT paths", () => {
    const live = [artifact("live-copy", "src/old.ts", "latest")];
    const projected = overlayLatestArtifacts(canonical(), live, false);

    expect(projected.latest).toHaveLength(1);
    expect(projected.latest[0]?.id).toBe("live-copy");
    expect(projected.history.total).toBe(2);
  });
});
