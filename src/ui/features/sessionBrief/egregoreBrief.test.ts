import { describe, expect, it } from "vitest";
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
  it("derives hero model from the provider string", () => {
    const contract = build();
    expect(contract.hero.model.id).toBe("deepseek-v4-flash");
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
    expect(tools && tools.kind === "chips" ? tools.items.map((i) => i.name) : []).toEqual([
      "shell_execute",
      "system_control",
    ]);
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
