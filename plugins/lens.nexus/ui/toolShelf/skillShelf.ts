// Every skill of this computer: those written in Lens, which it gives to the agents one chooses,
// and those that lie in the folders the programs look into themselves.
import { humanizeEnumToken } from "@/lib/humanLabels";
import { useCallback, useMemo } from "react";
import type { RoleAgentConfigReadResult } from "@/stores/roles";
import { harnessDescriptor } from "../harnesses";
import { useNexusSnapshot } from "../hooks";
import type { NexusUi } from "../runtime";
import { usePeople, useShelf, type Change, type Shelf } from "./useShelf";
import { spoken, whoInPlaces, whoInWords, type Kept, type People, type PlaceKind, type Who } from "./whoHas";

export type SkillOrigin = "lens" | "own" | "web" | "project" | "program";
export type FoundSkill = Readonly<{ id: string; name: string; description: string; origin: SkillOrigin; programs: readonly string[]; folders: readonly string[]; url: string | null; needs: readonly string[]; moreFiles: boolean; inPack: boolean }>;
export type SkillText = Readonly<{ text: string | null; sha256: string }>;
export type Skill = Readonly<{
  id: string;
  /** As its page names it. */
  name: string;
  title: string;
  says: string;
  origin: SkillOrigin;
  /** Where it comes from, in a word. */
  from: string;
  who: Who;
  /** Who has it, in one line, and what kind of place that is. */
  whoSays: string;
  whoIs: PlaceKind;
  url: string | null;
  needs: readonly string[];
  /** Its page points to files beside it, so the page alone is not the skill. */
  moreFiles: boolean;
  /** Somebody's pack brings it. */
  inPack: boolean;
  /** Its page, when Lens keeps it itself. */
  text?: string;
  /** What that page was made from: an address or a few words. */
  madeFrom?: string;
  remove?: () => Promise<unknown>;
}>;

const inList = (names: readonly string[]) => new Intl.ListFormat("en").format(names);

/** The page of a skill: its name, when to use it, and what to do. */
export const writeSkill = (name: string, says: string, body: string) => `---\nname: ${name}\ndescription: ${JSON.stringify(says.replace(/\s+/g, " ").trim())}\n---\n\n${body.trim()}\n`;
const DESCRIPTION = /^description:[ \t]*(.*(?:\r?\n[ \t]+.*)*)$/m;
const HEAD = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
/** What stands above the instructions of a page, for programs, and the instructions. */
export function readSkill(text: string): Readonly<{ head: string; says: string; body: string }> {
  const head = HEAD.exec(text);
  let says = ((head && DESCRIPTION.exec(head[1])?.[1]) ?? "").replace(/^[|>][+-]?(?=\s)/, "").replace(/\s+/g, " ").trim();
  if (says.startsWith("'") && says.endsWith("'")) says = says.slice(1, -1).replaceAll("''", "'");
  else if (says.startsWith('"')) try { says = String(JSON.parse(says)); } catch { /* It stays as it is written. */ }
  return { head: head?.[0] ?? "", says, body: text.slice(head?.[0].length ?? 0).trim() };
}
/** The same page with other words in it. */
export const reworded = (text: string, says: string, body: string) => `${readSkill(text).head.replace(DESCRIPTION, () => `description: ${JSON.stringify(says)}`)}\n${body}\n`;
/** The MCPs whose tools a page asks for. */
const needsOf = (head: string) => [...new Set([...head.matchAll(/\bmcp__([\w.-]+?)__/g)].map(([, name]) => name))];
/** The same page under another name. */
const renamed = (text: string, name: string, says: string) => {
  const { head, body } = readSkill(text);
  return /^name:.*$/m.test(head) ? text.replace(/^name:.*$/m, `name: ${name}`) : writeSkill(name, says, body);
};
/** A name programs take: "House style" becomes "house-style". */
export const skillName = (title: string) => title.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);

export type SkillSources = Readonly<{ found: readonly FoundSkill[]; config: RoleAgentConfigReadResult | null }>;
/** Null takes the entry away. */
export type KeepSkill = (scope: string, name: string, entry: Readonly<{ enabled: boolean; content?: string; from?: string }> | null) => Promise<unknown>;

const keptPlaces = (config: RoleAgentConfigReadResult | null, name: string): Record<string, Kept<string>> =>
  Object.fromEntries(Object.entries(config?.scopes ?? {}).flatMap(([scope, layer]) => {
    const entry = layer.skills?.[name];
    return entry ? [[scope, { enabled: entry.enabled, what: entry.content }]] : [];
  }));
const pageOf = (kept: Record<string, Kept<string>>) => Object.values(kept).find(({ what }) => what !== undefined)?.what;

export function readSkills({ found, config }: SkillSources, people: People, keep: KeepSkill): Skill[] {
  const names = new Set(Object.values(config?.scopes ?? {}).flatMap(({ skills }) => Object.keys(skills ?? {})));
  const own = [...names].flatMap((name): Skill[] => {
    const kept = keptPlaces(config, name);
    const text = pageOf(kept);
    // An entry without a page changes nothing for an agent.
    if (text === undefined) return [];
    const who = whoInPlaces({ kept, config, people, write: (scope, entry) => keep(scope, name, entry && { enabled: entry.enabled !== false, ...(entry.what === undefined ? {} : { content: entry.what }) }) });
    const only = who.only.filter((one) => one.on !== who.all);
    return [{
      id: `kept:${name}`, name, title: spoken(name), says: readSkill(text).says, origin: "own", from: "Yours", who, whoSays: whoInWords(who),
      whoIs: !who.all && only.length ? only[0].place.kind : "group", url: null, needs: needsOf(readSkill(text).head), moreFiles: false, inPack: false, text,
      madeFrom: Object.values(config?.scopes ?? {}).find(({ skills }) => skills?.[name]?.from)?.skills?.[name]?.from,
      remove: async () => { for (const scope of Object.keys(kept)) await keep(scope, name, null); },
    }];
  });
  const mine = new Set(own.map(({ name }) => name));
  // Nexus puts a skill of Lens into the folder of the agent that gets it.
  const others = found.filter((skill) => skill.origin !== "project" || !mine.has(skill.name)).map((skill): Skill => {
    const programs = inList(skill.programs.map((id) => harnessDescriptor(id)?.name ?? humanizeEnumToken(id, "Program")));
    const folders = skill.folders.length > 2 ? `${skill.folders[0]} and ${skill.folders.length - 1} more folders` : inList(skill.folders);
    const every = skill.name === "nexus-bus";
    const inFolder = skill.origin === "project";
    return {
      id: skill.id, name: skill.name, title: spoken(skill.name), says: skill.description, origin: skill.origin, url: skill.url, needs: skill.needs, moreFiles: skill.moreFiles, inPack: skill.inPack,
      from: { lens: "Lens", own: "Yours", web: skill.url ? repositoryOf(skill.url) : "The web", project: folders, program: programs }[skill.origin],
      whoSays: every ? "Everyone" : inFolder ? `In ${folders}` : `Agents on ${programs}`, whoIs: inFolder ? "project" : every ? "group" : "agent",
      who: { fixed: every ? "Every agent has this one. Lens needs it." : `Every agent on ${programs} finds it${inFolder ? ` when it works in ${folders}` : ""}, because it lies in a folder of that program. Lens can’t give it to only some of them.`,
        all: every, only: [], has: [], counts: "", others: [] },
    };
  });
  return [...own, ...others].sort((a, b) => a.title.localeCompare(b.title));
}

/** Whose repository an address leads into: "owner/name" on GitHub, with its site anywhere else. */
export const repositoryOf = (url: string) => {
  const { hostname, pathname } = new URL(url);
  return hostname === "github.com" ? pathname.split("/").slice(1, 3).join("/") : hostname + pathname;
};
/** An address without what every address starts with. */
export const plainAddress = (url: string) => url.replace(/^https?:\/\//, "");

export type SkillShelf = Omit<Shelf<SkillSources>, "sources"> & Readonly<{
  skills: readonly Skill[] | null;
  read: (skill: Skill) => Promise<SkillText>;
  /** Writes over the page the person was reading. */
  save: (skill: Skill, text: string, was: SkillText) => Promise<boolean>;
  /** Keeps a new one in Lens, for nobody yet, and says which it is. */
  add: (title: string, says: string, body: string, from?: string) => Promise<string | null>;
  copy: (skill: Skill, text: string) => Promise<string | null>;
}>;

export function useSkillShelf(ui: NexusUi): SkillShelf {
  const { runtimes, status } = useNexusSnapshot(ui.store);
  const people = usePeople(ui);
  const { backend } = ui.ctx;
  const gatewayUrl = status?.connected ? status.gatewayUrl ?? null : null;
  // As one text, so that a new list with the same folders is not read again.
  const work = useMemo(() => JSON.stringify([...new Set(runtimes.flatMap(({ cwd, remote }) => cwd && !remote ? [cwd] : []))].sort()), [runtimes]);
  const load = useCallback(async (): Promise<SkillSources> => {
    const [{ skills }, config] = await Promise.all([
      backend.invoke<{ skills: FoundSkill[] }>("skill_shelf", { folders: JSON.parse(work) }),
      backend.invoke<RoleAgentConfigReadResult>("agent_config_read", { harness: "claude", ...(gatewayUrl ? { expectedGatewayUrl: gatewayUrl } : {}) }).catch(() => null),
    ]);
    return { found: skills, config };
  }, [backend, gatewayUrl, work]);
  const { sources, ...shelf } = useShelf(load, "Lens can’t read the skills of this computer right now.", (failure) => failure instanceof Error ? failure.message : "Lens can’t save this skill right now.");
  const keep = useCallback<KeepSkill>((scope, name, entry) => backend.invoke("agent_config_set_scope", { scope, skills: { [name]: entry } }), [backend]);
  const skills = useMemo(() => sources && readSkills(sources, people, keep), [sources, people, keep]);
  const change: Change = shelf.change;
  const put = async (title: string, page: (name: string) => string, from?: string) => {
    const taken = new Set(skills?.map(({ name }) => name));
    const base = skillName(title);
    let name = base;
    for (let n = 2; taken.has(name); n += 1) name = `${base}-${n}`;
    return await change(() => keep("defaults", name, { enabled: false, content: page(name), ...(from ? { from } : {}) })) ? `kept:${name}` : null;
  };
  return {
    skills, ...shelf,
    read: useCallback(async (skill) => skill.text === undefined ? backend.invoke<SkillText>("skill_read", { id: skill.id, folders: JSON.parse(work) }) : { text: skill.text, sha256: "" }, [backend, work]),
    save: (skill, text, was) => change(async () => {
      if (skill.text === undefined) return backend.invoke("skill_save", { id: skill.id, text, sha256: was.sha256, folders: JSON.parse(work) });
      for (const [scope, { enabled, what }] of Object.entries(keptPlaces(sources?.config ?? null, skill.name))) if (what !== undefined) await keep(scope, skill.name, { enabled: enabled !== false, content: text });
    }),
    add: (title, says, body, from) => put(title, (name) => writeSkill(name, says, body), from),
    copy: (skill, text) => put(`My ${skill.name}`, (name) => renamed(text, name, skill.says), skill.url ?? `${skill.title}, ${skill.from}`),
  };
}
