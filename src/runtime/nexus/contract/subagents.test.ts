import { describe, expect, it } from "vitest";
import { liveSubagentsOf } from "./subagents";

const row = (id: string, kind: string, live = true) => (({ id, who: kind === "background_process" ? "shell" : "general-purpose", kind, startedAt: 1, live }) as unknown as NonNullable<Parameters<typeof liveSubagentsOf>[0]>[number]);

describe("the subagents that run now", () => {
  it("leaves out an agent's background commands, however many Nexus still lists", () => {
    const commands = Array.from({ length: 8 }, (_, at) => row(`claude-bg-${at}`, "background_process"));
    expect(liveSubagentsOf([...commands, row("a", "claude_subagent"), row("b", "claude_subagent")]).map(({ id }) => id)).toEqual(["a", "b"]);
  });

  it("leaves out what has ended, and counts one that was resumed once", () => {
    expect(liveSubagentsOf([row("a", "claude_subagent"), row("a", "claude_subagent"), row("b", "claude_subagent", false)]).map(({ id }) => id)).toEqual(["a"]);
  });
});
