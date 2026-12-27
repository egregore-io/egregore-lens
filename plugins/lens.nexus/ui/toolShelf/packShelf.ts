// The packs of skills: those on this computer, and those in the catalogs that lie here.
// What a pack says about itself is somebody else's text. It is only ever shown.
import { useCallback } from "react";
import { harnessDescriptor } from "../harnesses";
import type { NexusUi } from "../runtime";
import { fitsWords } from "./fitsWords";
import { plainAddress, repositoryOf } from "./skillShelf";
import { useShelf } from "./useShelf";
import { spoken } from "./whoHas";

export type PackPart = Readonly<{ name: string; says: string; path: string; id: string }>;
export type PackHook = Readonly<{ event: string; ways: readonly string[]; path: string }>;
export type PackServer = Readonly<{ name: string; starts: string; host: string; mcp: boolean }>;
export type PackInside = Readonly<{
  skills: readonly PackPart[];
  agents: readonly PackPart[];
  commands: readonly PackPart[];
  hooks: readonly PackHook[];
  servers: readonly PackServer[];
  /** Its skills bring files that can be run. */
  scripts: boolean;
  /** What it brings that Lens does not know, and what Lens could not read. */
  also: readonly string[];
  unread: readonly string[];
}>;
export type FoundPack = Readonly<{
  id: string; program: string; name: string; title: string; says: string; kind: string; url: string | null; home: string | null;
  have: boolean; on: boolean; version: string; commit: string; added: string; updated: string;
  /** It lies here, so it can be looked into. */
  here: boolean;
  /** A catalog on this computer has it. */
  listed: boolean;
  /** It is not here, and its public source can be looked at. */
  canFetch: boolean;
  inside: PackInside | null;
}>;
export type Pack = FoundPack & Readonly<{ programName: string; source: string }>;
export type FetchProblem = "offline" | "not found" | "busy" | "too large" | "too slow" | "failed";
export type PackEntry = Readonly<{ name: string; path: string; folder: boolean }>;
export type PackFolder = Readonly<{ entries: readonly PackEntry[]; more: number }>;
export type PackFile = Readonly<{ text: string | null; why: "no words" | "too long" | null }>;

export const readPacks = (found: readonly FoundPack[]): Pack[] => found.map((pack) => ({
  ...pack, title: pack.title || spoken(pack.name), kind: spoken(pack.kind),
  programName: harnessDescriptor(pack.program)?.name ?? pack.program,
  source: pack.url ? repositoryOf(pack.url) : "This computer",
}));

const many = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
/** What it brings, in a few words. */
export const insideWords = ({ skills, agents, hooks, servers }: PackInside) => [
  skills.length ? many(skills.length, "skill") : "", agents.length ? many(agents.length, "agent") : "", hooks.length ? many(hooks.length, "hook") : "",
  !skills.length && servers.length ? many(servers.length, servers.every(({ mcp }) => mcp) ? "MCP" : "helper") : "",
].filter(Boolean).join(", ") || "No skills";

const WHEN: Readonly<Record<string, readonly [name: string, when: string]>> = {
  SessionStart: ["At the start", "when a session starts"],
  SessionEnd: ["At the end", "when a session ends"],
  UserPromptSubmit: ["When you write", "each time you send a message"],
  PreToolUse: ["Before each step", "before a step"],
  PostToolUse: ["After each step", "after a step"],
  Stop: ["When done", "when an agent finishes"],
  SubagentStop: ["When a helper is done", "when a helper of an agent finishes"],
  PreCompact: ["Before it shortens", "before a long chat is shortened"],
  Notification: ["When it calls you", "when an agent calls you"],
};
const DOES: Readonly<Record<string, string>> = { command: "Runs a command", http: "Sends it to a web address", prompt: "Asks a model", agent: "Starts an agent" };
/** One thing that runs by itself: a name for it, and what happens when. */
export function hookWords({ event, ways }: PackHook): Readonly<{ name: string; says: string }> {
  const [name, when] = WHEN[event] ?? [event, `at “${event}”`];
  return { name, says: `${[...new Set(ways.map((way) => DOES[way] ?? "Does something"))].join(" and ") || "Does something"} ${when}` };
}

export type MayDo = Readonly<{ says: string; more: string; asks: boolean }>;
/** What a pack may do, from its own files. It says what is written there, and never that this is all right. */
export function mayDo({ skills, commands, agents, hooks, servers, scripts, also, unread }: PackInside): MayDo[] {
  const found: MayDo[] = [];
  if (hooks.length) found.push({
    says: hooks.some(({ ways }) => ways.includes("command")) ? "Runs commands without asking" : "Does things without asking",
    more: `${hooks.map((hook) => hookWords(hook).says).join(". ")}.`, asks: false,
  });
  const starts = servers.filter((server) => server.starts);
  if (starts.length) found.push({ says: starts.length === 1 ? "Starts a program" : `Starts ${starts.length} programs`, more: starts.map((server) => server.starts).join(", "), asks: false });
  const hosts = [...new Set(servers.flatMap(({ host }) => host || []))];
  if (hosts.length) found.push({ says: "Talks to other computers", more: hosts.join(", "), asks: false });
  if (also.length) found.push({ says: "Brings more than Lens knows", more: also.join(", "), asks: false });
  if (unread.length) found.push({ says: "Lens can’t read all of it", more: unread.join(", "), asks: false });
  if (scripts) found.push({ says: "Brings files an agent can run", more: "Its skills may ask for that.", asks: true });
  if (!found.length) found.push({ says: skills.length || commands.length || agents.length ? "Only adds text for agents to read" : "Brings nothing Lens knows", more: "", asks: true });
  return found;
}

const PROBLEMS: Readonly<Record<FetchProblem, string>> = {
  offline: "Lens can’t reach github.com. Are you online?",
  "not found": "It is not on github.com any more, or not public.",
  busy: "GitHub asks to wait a while. It lets only so many look in one hour.",
  "too large": "This pack is too large to look into here.",
  "too slow": "GitHub took too long to answer.",
  failed: "Lens couldn’t read what GitHub sent.",
};
export const problemWords = (problem: FetchProblem) => PROBLEMS[problem];
/** Asking again would bring the same. */
export const isFinal = (problem: FetchProblem) => problem === "too large";

/** Everything in a pack that can be looked for. */
export const packFits = (words: string, pack: Pack) =>
  fitsWords(words, pack.title, pack.name, pack.source, pack.says, ...(pack.inside?.skills.flatMap(({ name, says }) => [name, says]) ?? []));

/** Always the same number for the same name. */
export const numberOf = (name: string) => [...name].reduce((sum, sign) => (sum * 31 + sign.charCodeAt(0)) % 9973, 7);
/** Others of its kind, always the same ones. */
export const alike = (pack: Pack, packs: readonly Pack[]) => packs.filter((one) => one.id !== pack.id && one.kind === pack.kind && one.kind !== "Other")
  .sort((a, b) => numberOf(pack.id + a.id) - numberOf(pack.id + b.id)).slice(0, 6);

export const websiteOf = ({ home, url }: Pack) => {
  if (!home || new URL(home).hostname === "github.com" || home === url) return null;
  return { url: home, says: plainAddress(home).replace(/^www\./, "").replace(/\/$/, "") };
};

export function usePackShelf(ui: NexusUi) {
  const { backend } = ui.ctx;
  const load = useCallback(async () => readPacks((await backend.invoke<{ packs: FoundPack[] }>("skill_packs", {})).packs), [backend]);
  const { sources, error, again } = useShelf(load, "Lens can’t read the packs of this computer right now.", String);
  return {
    packs: sources, error, again,
    look: useCallback((id: string) => backend.invoke<PackInside>("skill_pack", { id }), [backend]),
    /** Asks github.com, so only for the pack somebody has opened. */
    fetch: useCallback((id: string) => backend.invoke<{ inside: PackInside | null; problem: FetchProblem | null }>("skill_pack_fetch", { id }), [backend]),
    folder: useCallback((id: string, path: string) => backend.invoke<PackFolder>("skill_pack_folder", { id, path }), [backend]),
    file: useCallback((id: string, path: string) => backend.invoke<PackFile>("skill_pack_file", { id, path }), [backend]),
  };
}
export type PackShelf = ReturnType<typeof usePackShelf>;
