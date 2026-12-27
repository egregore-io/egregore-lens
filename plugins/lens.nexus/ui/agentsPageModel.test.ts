import { describe, expect, it } from "vitest";
import {
  LOCAL_MACHINE_LABEL,
  selectAgentsPageSummary,
  type AgentRosterRowFact,
} from "./agentsPageModel";

function makeRow(index: number, over: Partial<AgentRosterRowFact> = {}): AgentRosterRowFact {
  const name = over.name ?? `Agent-${String(index).padStart(2, "0")}`;
  return {
    key: `local:a-${index}:s-${index}:${name}`,
    agentId: `a-${index}`,
    sessionId: `s-${index}`,
    name,
    displayName: name,
    avatarSeed: name,
    roleLabel: "Builder",
    harness: "codex",
    harnessName: "Codex",
    project: `Project-${index % 10}`,
    machine: LOCAL_MACHINE_LABEL,
    node: null,
    remote: false,
    stateGroup: "quiet",
    statusLabel: "Idle",
    currentWork: null,
    compacting: false,
    waitingCount: 0,
    signInRequired: false,
    unreachable: false,
    ramBytes: null,
    ramLabel: null,
    canOpenProfile: true,
    ...over,
  };
}

describe("agentsPageModel", () => {
  it("caps Places faces (14 wide, 12 narrow, 2 remote), prioritizes waiting then working, and groups the rest into at most 8 project dots", () => {
    const localRows = Array.from({ length: 30 }, (_, i) =>
      makeRow(i + 1, {
        stateGroup: i < 2 ? "waiting" : i < 8 ? "working" : "quiet",
        harness: i % 3 === 0 ? "claude" : "codex",
        harnessName: i % 3 === 0 ? "Claude Code" : "Codex",
        project: `Proj-${i % 10}`,
      }),
    );
    const remoteRows = Array.from({ length: 5 }, (_, i) =>
      makeRow(100 + i, {
        name: `Remote-${i + 1}`,
        displayName: `Remote-${i + 1}@builder`,
        machine: "builder",
        node: "builder",
        remote: true,
        stateGroup: i === 0 ? "working" : "quiet",
      }),
    );
    const all = [...localRows, ...remoteRows];

    const wide = selectAgentsPageSummary(all, null, {
      query: "",
      machine: null,
      harness: null,
      narrow: false,
      expandedGroups: {},
    });

    // Only used harnesses appear (claude + codex, not unused harnesses)
    expect(wide.usedHarnesses.map((h) => h.harness).sort()).toEqual(["claude", "codex"]);

    const main = wide.computers.find((c) => c.isLocal)!;
    const remote = wide.computers.find((c) => c.machine === "builder")!;
    expect(main.shownFaces).toHaveLength(14);
    expect(main.shownFaces.slice(0, 2).every((r) => r.stateGroup === "waiting")).toBe(true);
    expect(main.shownFaces.slice(2, 8).every((r) => r.stateGroup === "working")).toBe(true);
    expect(main.hiddenCount).toBe(16);
    expect(main.hasShowAll).toBe(true);
    expect(main.clusters.length).toBeLessThanOrEqual(8);
    // Clusters represent ALL agents on that computer by project (not only hidden rows)
    expect(main.clusters.reduce((sum, c) => sum + c.count, 0)).toBe(30);

    expect(remote.shownFaces).toHaveLength(2);
    expect(remote.shownFaces[0]!.stateGroup).toBe("working");
    expect(remote.hiddenCount).toBe(3);

    const narrow = selectAgentsPageSummary(all, null, {
      query: "",
      machine: null,
      harness: null,
      narrow: true,
      expandedGroups: {},
    });
    expect(narrow.computers.find((c) => c.isLocal)!.shownFaces).toHaveLength(12);
  });

  it("shows up to 18 faces wide (14 narrow) when that shows everyone on this computer", () => {
    const rows = Array.from({ length: 17 }, (_, i) => makeRow(i + 1));
    const wide = selectAgentsPageSummary(rows, null, {
      query: "",
      machine: null,
      harness: null,
      narrow: false,
      expandedGroups: {},
    });
    const main = wide.computers.find((c) => c.isLocal)!;
    expect(main.shownFaces).toHaveLength(17);
    expect(main.hiddenCount).toBe(0);
    expect(main.hasShowAll).toBe(false);
  });

  it("folds quiet groups over 60 agents to 8 unless expanded and ranks name matches first on search", () => {
    const rows = Array.from({ length: 65 }, (_, i) =>
      makeRow(i + 1, {
        name: i === 64 ? "Harbor" : `Worker-${String(i + 1).padStart(2, "0")}`,
        currentWork: i === 10 ? "Checking harbor lights" : null,
      }),
    );

    const folded = selectAgentsPageSummary(rows, null, {
      query: "",
      machine: null,
      harness: null,
      narrow: false,
      expandedGroups: {},
    });
    const quietGroup = folded.listGroups.find((g) => g.group === "quiet")!;
    expect(quietGroup.visibleRows).toHaveLength(8);
    expect(quietGroup.foldedCount).toBe(57);

    const expanded = selectAgentsPageSummary(rows, null, {
      query: "",
      machine: null,
      harness: null,
      narrow: false,
      expandedGroups: { quiet: true },
    });
    expect(expanded.listGroups.find((g) => g.group === "quiet")!.visibleRows).toHaveLength(65);

    const searched = selectAgentsPageSummary(rows, null, {
      query: "harbor",
      machine: null,
      harness: null,
      narrow: false,
      expandedGroups: {},
    });
    expect(searched.searchResults?.map((r) => r.name)).toEqual(["Harbor", "Worker-11"]);
  });
});
