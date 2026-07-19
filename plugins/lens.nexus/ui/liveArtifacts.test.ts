// Direct projection tests for the live artifact overlay: the two edges that
// index-level rendering never exercises head-on — (1) a stream with no
// input-role row (tool/agent-only replays) claims NOTHING as "latest", and
// (2) synthetic fallback rows (when <= 0) never invent a timestamp.
import { describe, expect, it } from "vitest";
import { latestArtifactsFromStream, overlayLatestArtifacts } from "./liveArtifacts";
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


// Direct regressions for the overlay merge itself (Bob blocker 4): the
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
