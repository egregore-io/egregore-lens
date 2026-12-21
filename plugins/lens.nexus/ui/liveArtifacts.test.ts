// Direct projection tests for the live artifact overlay: the two edges that
// index-level rendering never exercises head-on — (1) a stream with no
// input-role row (tool/agent-only replays) claims NOTHING as "latest", and
// (2) synthetic fallback rows (when <= 0) never invent a timestamp.
import { describe, expect, it, vi } from "vitest";
import { latestArtifactsFromStream, overlayLatestArtifacts } from "./liveArtifacts";
import type { SessionBriefContract } from "@/ui/features/sessionBrief";
import type { NexusStreamRow } from "./sessionStreamStore";

const noop = () => {};

const toolRow = (over: Partial<NexusStreamRow> = {}): NexusStreamRow => ({
  id: "r1",
  role: "tool",
  when: 100,
  text: "",
  tool: {
    id: "t1",
    name: "write_file",
    status: "completed",
    args: JSON.stringify({ file_path: "/repo/a.ts" }),
    result: "",
  },
  ...over,
});

describe("latestArtifactsFromStream", () => {
  it("returns [] for a tool/agent-only stream (no input-role turn boundary)", () => {
    const rows: NexusStreamRow[] = [
      toolRow(),
      { id: "r2", role: "agent", when: 101, text: "done", tool: null },
    ];
    expect(latestArtifactsFromStream(rows, noop)).toEqual([]);
  });

  it("returns [] for an empty stream", () => {
    expect(latestArtifactsFromStream([], noop)).toEqual([]);
  });

  it("omits createdAt for synthetic fallback rows (when <= 0)", () => {
    const rows: NexusStreamRow[] = [
      { id: "r0", role: "user", when: 0, text: "go", tool: null },
      toolRow({ id: "r1", when: 0 }),
    ];
    const artifacts = latestArtifactsFromStream(rows, noop);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]!.name).toBe("a.ts");
    expect(artifacts[0]!.createdAt).toBeUndefined();
    expect("createdAt" in artifacts[0]!
      ? artifacts[0]!.createdAt === undefined
      : true).toBe(true);
  });

  it("stamps createdAt from real fact times (when > 0)", () => {
    const rows: NexusStreamRow[] = [
      { id: "r0", role: "user", when: 50, text: "go", tool: null },
      toolRow({ when: 100 }),
    ];
    const artifacts = latestArtifactsFromStream(rows, noop);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]!.createdAt).toBe(100);
  });
});


// Direct regressions for the overlay merge itself (Reviewer blocker 4): the
// canonical/live composition rules must hold without going through the
// plugin UI — turn-active demotion, quiescent merge, total accounting,
// dedupe precedence, and search recency demotion.
type Drilldown = Parameters<typeof overlayLatestArtifacts>[0];

const art = (id: string, path: string, over: Record<string, unknown> = {}) =>
  ({
    id,
    name: path.split("/").at(-1)!,
    kind: "ts",
    recency: "latest",
    sub: "write",
    actions: { primary: "open", revealPath: path, open: noop },
    ...over,
  }) as Drilldown["latest"][number];

const drilldown = (over: Partial<Drilldown> = {}): Drilldown => ({
  latest: [art("c1", "/repo/canonical.ts")],
  history: { initial: [], total: 1 },
  search: async () => [art("c1", "/repo/canonical.ts")],
  ...over,
});

describe("overlayLatestArtifacts", () => {
  const live = [art("live:t1:0:/repo/live.ts", "/repo/live.ts", { createdAt: 500 })];

  it("turn-active: live rows own latest; canonical latest demotes to an Earlier group", () => {
    const merged = overlayLatestArtifacts(drilldown(), live, true);
    expect(merged.latest).toEqual(live);
    expect(merged.history.initial).toHaveLength(1);
    const earlier = merged.history.initial[0]!;
    expect(earlier.label).toBe("Earlier");
    expect(earlier.artifacts.map((a) => a.recency)).toEqual(["earlier"]);
    expect(merged.history.total).toBe(2); // 1 canonical + 1 genuinely new live
    expect(merged.latestAt).toBe(500);
  });

  it("turn-active with no live rows still demotes canonical latest (no phantom latest)", () => {
    const merged = overlayLatestArtifacts(drilldown(), [], true);
    expect(merged.latest).toEqual([]);
    expect(merged.history.initial[0]!.artifacts).toHaveLength(1);
  });

  it("quiescent with no live rows returns canonical unchanged", () => {
    const canonical = drilldown();
    expect(overlayLatestArtifacts(canonical, [], false)).toBe(canonical);
  });

  it("quiescent merge: live rows prepend and dedupe against canonical by path", () => {
    const dupLive = [art("live:dup", "/repo/canonical.ts", { createdAt: 900 })];
    const merged = overlayLatestArtifacts(drilldown(), dupLive, false);
    // Same path — live wins the dedupe, count does not inflate.
    expect(merged.latest).toHaveLength(1);
    expect(merged.latest[0]!.id).toBe("live:dup");
    expect(merged.history.total).toBe(1); // duplicate is NOT new
    expect(merged.latestAt).toBe(900);
  });

  it("total accounting only counts genuinely new live paths", () => {
    const mixed = [
      art("live:dup", "/repo/canonical.ts"),
      art("live:new", "/repo/new.ts"),
    ];
    const merged = overlayLatestArtifacts(drilldown(), mixed, false);
    expect(merged.history.total).toBe(2); // 1 canonical + 1 new
  });

  it("search overlay: live matches lead, canonical latest demotes while turn-active", async () => {
    const merged = overlayLatestArtifacts(drilldown(), live, true);
    const results = await merged.search("repo");
    expect(results[0]!.id).toBe("live:t1:0:/repo/live.ts");
    const canonicalHit = results.find((a) => a.id === "c1");
    expect(canonicalHit?.recency).toBe("earlier");
  });

  it("search overlay quiescent: canonical recency is untouched", async () => {
    const merged = overlayLatestArtifacts(drilldown(), live, false);
    const results = await merged.search("canonical");
    const canonicalHit = results.find((a) => a.id === "c1");
    expect(canonicalHit?.recency).toBe("latest");
  });

  it("turn-active load(): loaded history dedupes under one Earlier group", async () => {
    const canonical = drilldown({
      history: {
        initial: [],
        total: 1,
        load: async () => [
          {
            id: "h1",
            label: "History",
            artifacts: [art("c1", "/repo/canonical.ts", { recency: "earlier" })],
          },
        ],
      },
    });
    const merged = overlayLatestArtifacts(canonical, live, true);
    const groups = await merged.history.load!();
    expect(groups).toHaveLength(1);
    expect(groups[0]!.label).toBe("Earlier");
    // canonical.latest + loaded duplicate collapse to one row
    expect(groups[0]!.artifacts).toHaveLength(1);
  });
});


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


// Blocker regressions: latestAt provenance and the single identity rule.
describe("overlayLatestArtifacts latestAt/identity", () => {
  it("active with no live rows: latestAt is absent even when canonical has one", () => {
    const merged = overlayLatestArtifacts(drilldown({ latestAt: 400 }), [], true);
    expect(merged.latestAt).toBeUndefined();
  });

  it("active: latestAt derives only from live rows, never a newer canonical", () => {
    const olderLive = [art("live:o", "/repo/older.ts", { createdAt: 500 })];
    const merged = overlayLatestArtifacts(drilldown({ latestAt: 900 }), olderLive, true);
    expect(merged.latestAt).toBe(500);
  });

  it("quiescent: latestAt is the max of live and canonical", () => {
    const olderLive = [art("live:o", "/repo/older.ts", { createdAt: 500 })];
    const merged = overlayLatestArtifacts(drilldown({ latestAt: 900 }), olderLive, false);
    expect(merged.latestAt).toBe(900);
  });

  const withInitial = () =>
    drilldown({
      history: {
        initial: [
          { id: "h", label: "History", artifacts: [art("h1", "/repo/hist.ts", { recency: "earlier" })] },
        ],
        total: 2,
      },
    });

  it("live-vs-initial (active): colliding key renders once; total not inflated", () => {
    const liveDup = [art("live:h", "/repo/hist.ts")];
    const merged = overlayLatestArtifacts(withInitial(), liveDup, true);
    expect(merged.latest.map((a) => a.id)).toEqual(["live:h"]);
    const earlierIds = merged.history.initial.flatMap((g) => g.artifacts.map((a) => a.id));
    expect(earlierIds).toEqual(["c1"]); // demoted canonical latest only — no hist.ts twin
    expect(merged.history.total).toBe(2);
  });

  it("live-vs-initial (quiescent): duplicate drops out of initial history", () => {
    const liveDup = [art("live:h", "/repo/hist.ts")];
    const merged = overlayLatestArtifacts(withInitial(), liveDup, false);
    expect(merged.latest.map((a) => a.id)).toEqual(["live:h", "c1"]);
    expect(merged.history.initial).toEqual([]); // sole row superseded; empty group removed
    expect(merged.history.total).toBe(2);
  });

  const withLazy = () =>
    drilldown({
      history: {
        initial: [],
        total: 2,
        load: async () => [
          { id: "lz", label: "Older", artifacts: [art("lz1", "/repo/lazy.ts", { recency: "earlier" })] },
        ],
      },
    });

  it("live-vs-loaded (active): loaded duplicate dropped; lazy pages block provisional counting", async () => {
    const liveDup = [art("live:z", "/repo/lazy.ts")];
    const merged = overlayLatestArtifacts(withLazy(), liveDup, true);
    expect(merged.history.total).toBe(2); // never inflated by a lazy collision
    const groups = await merged.history.load!();
    const ids = groups.flatMap((g) => g.artifacts.map((a) => a.id));
    expect(ids).toEqual(["c1"]); // demoted latest survives; lazy twin superseded
  });

  it("live-vs-loaded (quiescent): loaded duplicate dropped; total untouched", async () => {
    const liveDup = [art("live:z", "/repo/lazy.ts")];
    const merged = overlayLatestArtifacts(withLazy(), liveDup, false);
    expect(merged.history.total).toBe(2);
    const groups = await merged.history.load!();
    expect(groups).toEqual([]); // sole lazy row superseded by the live key
  });

  it("genuinely new live keys only count when canonical history is fully materialized", () => {
    const fresh = [art("live:n", "/repo/new.ts")];
    expect(overlayLatestArtifacts(drilldown(), fresh, true).history.total).toBe(2);
    expect(overlayLatestArtifacts(withLazy(), fresh, true).history.total).toBe(2);
  });
});
