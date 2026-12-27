import { expect, it, vi } from "vitest";
import type { RoleAgentConfigReadResult } from "@/stores/roles";
import { readSkill, readSkills, reworded, skillName, writeSkill, type FoundSkill } from "./skillShelf";
import { nobodyHasIt } from "./whoHas";

const people = {
  agents: [{ agentId: "a1", name: "Reviewer" }, { agentId: "a2", name: "Writer" }], projects: [], roles: [],
  names: { project: (id: string) => id, role: (id: string) => id, agent: (id: string) => ({ a1: "Reviewer", a2: "Writer" })[id] ?? id },
};
const text = writeSkill("house-style", 'The words we "use".', "Keep it short.");
const found = (more: Partial<FoundSkill>): FoundSkill => ({ id: "/x/SKILL.md", name: "x", description: "", origin: "own", programs: ["claude"], folders: [], url: null, needs: [], moreFiles: false, inPack: false, ...more });

function read(scopes: Record<string, unknown>, others: FoundSkill[] = []) {
  const keep = vi.fn(async () => {});
  const config = { version: 2, multiGroupMode: false, groups: {}, agentGroups: {}, scopes, effective: null } as unknown as RoleAgentConfigReadResult;
  return { keep, skills: readSkills({ found: others, config }, people, keep) };
}

it("a page keeps its name, its line and its words", () => {
  expect(readSkill(text)).toMatchObject({ says: 'The words we "use".', body: "Keep it short." });
  expect(readSkill("Only words.")).toEqual({ head: "", says: "", body: "Only words." });
  expect(readSkill("---\nname: a\ndescription: >-\n  Two\n  lines.\nother: 1\n---\nText.")).toMatchObject({ says: "Two lines.", body: "Text." });
  expect(readSkill(reworded("---\nname: a\ndescription: >-\n  Two\n  lines.\nother: 1\n---\nText.", "One.", "More."))).toEqual({ head: '---\nname: a\ndescription: "One."\nother: 1\n---\n', says: "One.", body: "More." });
  expect(skillName("  Thank-you letters! ")).toBe("thank-you-letters");
});

it("a skill kept in Lens goes to those one chooses", async () => {
  const { keep, skills: [skill] } = read({ defaults: { skills: { "house-style": { enabled: false, content: text, from: "https://github.com/some/skills" } } } });
  expect(skill).toMatchObject({ madeFrom: "https://github.com/some/skills", title: "House style", whoSays: "Nobody", from: "Yours" });
  expect(nobodyHasIt(skill.who)).toBe(true);
  await skill.who.others.find(({ id }) => id === "agent:a2")!.add();
  expect(keep).toHaveBeenLastCalledWith("agent:a2", "house-style", { enabled: true });
  const [now] = read({ defaults: { skills: { "house-style": { enabled: false, content: text } } }, "agent:a2": { skills: { "house-style": { enabled: true } } } }).skills;
  expect([now.whoSays, now.whoIs, now.who.has.map(({ name }) => name)]).toEqual(["Writer", "agent", ["Writer"]]);
});

it("a switch without a page is no skill, and one in a folder says which programs find it", () => {
  const { skills } = read({ defaults: { skills: { pdf: { enabled: true } } } }, [
    found({ name: "copy-writing", programs: ["claude", "codex"], origin: "web", url: "https://github.com/some/skills/tree/abc/copy-writing" }),
    found({ id: "/shop/SKILL.md", name: "till", origin: "project", folders: ["shop"] }),
  ]);
  expect(skills.map(({ title, from, whoSays }) => [title, from, whoSays])).toEqual([["Copy writing", "some/skills", "Agents on Claude and Codex"], ["Till", "shop", "In shop"]]);
  expect(skills.every(({ who }) => who.fixed)).toBe(true);
});
