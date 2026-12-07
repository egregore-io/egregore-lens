import { describe, expect, it, vi } from "vitest";
import { buildEgregoreBriefContract } from "./egregoreBrief";

// The egregore lane maps the REAL session meta keys (meta.json shape) — not
// the wished-for ones. Fixture keys mirror a live session verbatim.
const REAL_META = {
  agent_settings: { auxiliaries: { pager: "pager" }, reasoning: "on" },
  created_at: 1783249014556,
  provider: "opencode-go:deepseek-v4-flash",
  scaffolds: ["shell", "internal_notes", "file_manager", "task_list"],
  title: "New session",
  last_total_tokens: 3938,
  total_tokens: 8030,
  provider_request_count: 2,
};

function build(overrides: Record<string, unknown> = {}) {
  return buildEgregoreBriefContract({
    directory: "/data/sessions/abc",
    meta: { ...REAL_META, ...overrides },
    rawRequestCount: null,
    sessionId: "abc",
    tools: [
      { name: "shell_execute", description: "run a command", source: "shell" },
      { name: "system_control", description: "control ops", source: "core" },
    ],
    lanes: [
      {
        agentId: "worker",
        taskId: null,
        role: "main",
        lifecycle: "resident",
        status: "running",
        isMain: true,
        parentAgentId: null,
        updatedAt: 1,
      },
      {
        agentId: "pager-1",
        taskId: "t1",
        role: "pager",
        lifecycle: "resident",
        status: "running",
        isMain: false,
        parentAgentId: "worker",
        updatedAt: 2,
      },
    ],
  });
}

describe("buildEgregoreBriefContract (real meta keys)", () => {
  it("derives model from the provider string in the Profile card (omitted from hero)", () => {
    const contract = build();
    expect(contract.hero.model).toBeUndefined();
    const profile = contract.details.find((card) => card.id === "profile");
    expect(profile?.rows).toContainEqual(
      expect.objectContaining({ label: "Model", value: "deepseek-v4-flash" }),
    );
  });

  it("reports context used from last_total_tokens and total from total_tokens", () => {
    const contract = build();
    expect(contract.context.kind).not.toBe("traffic");
    if (contract.context.kind === "traffic") {
      throw new Error("egregore brief must use token context");
    }
    expect(contract.context.used).toBe(3938);
    expect(contract.context.total).toBe(8030);
    expect(contract.context.max).toBeUndefined();
  });

  it("fills the tools section from the live registry", () => {
    const contract = build();
    const tools = contract.session.find(
      (section) => section.kind === "chips" && section.id === "tools",
    );
    expect(
      tools && tools.kind === "chips" ? tools.items.map((i) => i.name) : [],
    ).toEqual(["shell_execute", "system_control"]);
  });

  it("lists meta scaffolds even without live state records, attributing tools", () => {
    const contract = build();
    const scaffolds = contract.session.find(
      (section) => section.kind === "scaffolds",
    );
    expect(
      scaffolds && scaffolds.kind === "scaffolds"
        ? scaffolds.items.map((item) => item.key)
        : [],
    ).toEqual(["shell", "internal_notes", "file_manager", "task_list"]);
    const shell =
      scaffolds && scaffolds.kind === "scaffolds"
        ? scaffolds.items.find((item) => item.key === "shell")
        : null;
    expect(shell?.tools.map((tool) => tool.name)).toEqual(["shell_execute"]);
  });

  it("surfaces auxiliary lanes as subagent task rows (main excluded)", () => {
    const contract = build();
    expect(contract.tasks.subagents.map((row) => row.id)).toEqual(["pager-1"]);
    expect(contract.tasks.subagents[0]!.live).toBe(true);
  });

  it("builds Parameters and Auxiliaries detail cards from agent_settings", () => {
    const contract = build();
    const ids = contract.details.map((card) => card.id);
    expect(ids).toContain("parameters");
    expect(ids).toContain("auxiliaries");
    const aux = contract.details.find((card) => card.id === "auxiliaries")!;
    expect(aux.rows.some((row) => row.label === "pager")).toBe(true);
  });

  it("omits Parameters/Auxiliaries when agent_settings is empty", () => {
    const contract = build({ agent_settings: {} });
    const ids = contract.details.map((card) => card.id);
    expect(ids).not.toContain("parameters");
    expect(ids).not.toContain("auxiliaries");
  });
});

describe("buildEgregoreBriefContract system control fold", () => {
  it("maps the live system_control block into a session section", () => {
    const contract = buildEgregoreBriefContract({
      directory: null,
      meta: null,
      rawRequestCount: null,
      sessionId: "s1",
      systemControl: {
        ops: ["recall", "save_memory", "system_control"],
        granted: ["paging", "rewind"],
      },
      controlRequest: {
        purpose: "shell_approval",
        instructions: "Approve: rm -rf build/",
      },
    });
    const section = contract.session.find(
      (candidate) => candidate.kind === "system-control",
    );
    expect(section).toBeTruthy();
    if (section?.kind !== "system-control") throw new Error("wrong kind");
    expect(section.ops).toEqual(["recall", "save_memory", "system_control"]);
    expect(section.granted).toEqual(["paging", "rewind"]);
    expect(section.activeRequest).toEqual({
      label: "shell_approval",
      detail: "Approve: rm -rf build/",
    });
  });

  it("hides the fold when the session reports no system_control surface", () => {
    const contract = buildEgregoreBriefContract({
      directory: null,
      meta: null,
      rawRequestCount: null,
      sessionId: "s1",
      systemControl: null,
    });
    expect(
      contract.session.some((candidate) => candidate.kind === "system-control"),
    ).toBe(false);
  });
});

describe("buildEgregoreBriefContract drilldown (artifact feed)", () => {
  const GROUPS = [
    {
      id: "turn-5",
      label: "TURN 5",
      turn: 5,
      artifacts: [
        {
          id: "a1",
          name: "shot.png",
          kind: "png",
          path: "/p/shot.png",
          turn: 5,
          created_at_ms: 99,
        },
      ],
    },
    {
      id: "turn-3",
      label: "TURN 3",
      turn: 3,
      artifacts: [
        {
          id: "a2",
          name: "app.css",
          kind: "diff",
          path: "/p/app.css",
          sub: "edit",
          turn: 3,
          created_at_ms: 42,
        },
      ],
    },
  ];

  function buildWithArtifacts(open = vi.fn()) {
    return {
      open,
      contract: buildEgregoreBriefContract({
        directory: null,
        meta: null,
        rawRequestCount: null,
        sessionId: "s1",
        artifacts: {
          groups: GROUPS,
          total: 2,
          search: async () => [],
          open,
        },
      }),
    };
  }

  it("maps the newest group into latest and the rest into history", () => {
    const { contract } = buildWithArtifacts();
    expect(contract.drilldown.latest.map((a) => a.id)).toEqual(["a1"]);
    expect(contract.drilldown.latest[0]?.recency).toBe("latest");
    expect(contract.drilldown.latest[0]?.createdAt).toBe(99);
    expect(contract.drilldown.latestAt).toBe(99);
    expect(contract.drilldown.history.initial.map((g) => g.label)).toEqual([
      "TURN 3",
    ]);
    expect(
      contract.drilldown.history.initial[0]?.artifacts[0]?.recency,
    ).toBe("earlier");
    expect(
      contract.drilldown.history.initial[0]?.artifacts[0]?.createdAt,
    ).toBe(42);
    expect(contract.drilldown.history.total).toBe(2);
  });

  it("routes artifact open through the provided explorer opener", () => {
    const { contract, open } = buildWithArtifacts();
    contract.drilldown.latest[0]!.actions.open?.();
    expect(open).toHaveBeenCalledWith("/p/shot.png");
    expect(contract.drilldown.latest[0]!.actions.revealPath).toBe(
      "/p/shot.png",
    );
  });

  it("renders an honest empty drilldown when artifacts are not loaded", () => {
    const contract = buildEgregoreBriefContract({
      directory: null,
      meta: null,
      rawRequestCount: null,
      sessionId: "s1",
      artifacts: null,
    });
    expect(contract.drilldown.latest).toEqual([]);
    expect(contract.drilldown.history.total).toBe(0);
  });

  it("fails an older or malformed artifact payload closed instead of crashing the region", () => {
    const contract = buildEgregoreBriefContract({
      directory: null,
      meta: null,
      rawRequestCount: null,
      sessionId: "s1",
      artifacts: {
        groups: undefined,
        total: 0,
        search: async () => [],
        open: vi.fn(),
      } as never,
    });

    expect(contract.drilldown.latest).toEqual([]);
    expect(contract.drilldown.history.total).toBe(0);
  });

  // Parent-spec ruling #5: artifacts land in the brief, NEVER as end-of-reply
  // cards in the transcript. The brief contract is the ONLY artifact surface;
  // this guards the mapping stays here (chat rows carry no artifact kind).
  it("keeps artifacts out of task rows and sections (brief-only surface)", () => {
    const { contract } = buildWithArtifacts();
    expect(contract.tasks.subagents).toEqual([]);
    expect(
      contract.session.every(
        (section) => section.kind !== ("artifacts" as never),
      ),
    ).toBe(true);
  });
});
