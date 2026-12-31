import type { Link } from "./DrawingLines";
import texts from "./drawingTexts.json";
/** [part, what it does, what travels to it]. `lens`, `program` and `phone` are always there; the others only while their group is open. */
export type Step = readonly [id: string, says: string, word: string, quick?: true];
export type Way = { name: string; note?: string; steps: (agent: string) => readonly Step[] };
type Told = { id: string; says: string; carries: string };
const told = texts as unknown as { parts: Record<string, { name: string; note: string; says: string }>; ways: { name: string; steps: Told[] }[]; other_agents: Record<string, Told[]>; closed: Record<string, [string, string]>; without: Record<string, { stops: string; stays: string; also?: string }> };
export const WITHOUT = told.without;
export const PARTS = told.parts;
/** How a message goes in and how the answer is read differs from program to program. */
const own = (agent: string, step: Told): Told => {
  const list = told.other_agents[agent], way = ["mux", "server"].includes(step.id) ? list?.find(entry => ["mux", "server"].includes(entry.id)) : step.id === "reader" ? list?.find(entry => entry.id === "reader") : undefined;
  return way ?? step;
};
/** The rest of an answer takes the same way, and quickly: one has just read it all. */
const REST: Step[] = (["reader", "hub", "live", "wal", "sock", "line", "lens"] as const).map((id): Step => [id, "", "next piece", true]);
export const WAYS: Way[] = told.ways.map((way, at) => ({ name: way.name, steps: agent => {
  const steps = way.steps.map((step): Step => { const { id, says, carries } = own(agent, step); return [id, says, carries]; });
  if (at) return steps;
  const later = steps.map(step => step[0]).lastIndexOf("program");
  return [...steps.slice(0, later + 1), ...REST, ...steps.slice(later + 1)];
} }));
export const LINKS: Link[] = [
  { from: "lens", to: "list" }, { from: "list", to: "main" }, { from: "main", to: "key" }, { from: "key", to: "check", word: "daemon.ipc" }, { from: "main", to: "line", only: true }, { from: "main", to: "host", faint: true, many: 3 }, { from: "main", to: "python", many: 4 }, { from: "lens", to: "line", only: true },
  { from: "line", to: "sock", word: "lens-bridge.sock" }, { from: "sock", to: "lanes" }, { from: "lanes", to: "pass" }, { from: "live", to: "wal" }, { from: "wal", to: "sock" }, { from: "live", to: "db", faint: true, many: 3 }, { from: "pass", to: "check" }, { from: "hub", to: "live" }, { from: "sock", to: "pact", only: true },
  { from: "check", to: "once" }, { from: "once", to: "store" }, { from: "store", to: "route" }, { from: "hub", to: "pact" }, { from: "plugins", to: "hub", faint: true, many: 3 }, { from: "jobs", to: "route", faint: true, many: 3 }, { from: "host", to: "store", only: true },
  { from: "route", to: "mux" }, { from: "route", to: "server" }, { from: "route", to: "acp", faint: true, many: 3 }, { from: "acp", to: "adapter", faint: true, many: 3 }, { from: "adapter", to: "program", faint: true, many: 3 }, { from: "mux", to: "program" }, { from: "server", to: "program" }, { from: "program", to: "reader" }, { from: "reader", to: "hub" },
  { from: "gateway", to: "store", many: 5 }, { from: "gateway", to: "relay", many: 5 }, { from: "relay", to: "phone", many: 5 }, { from: "relay", to: "far", many: 5 }, { from: "gateway", to: "main", many: 5 }, { from: "python", to: "gateway", only: true }, { from: "hub", to: "gateway", only: true },
];
/** What a closed part says when something passes through it. */
export const CLOSED: Record<string, [out: string, back: string]> = told.closed;

/** The drawing in words, for whoever reads without a screen: a model, a search, a terminal. */
export const drawingAsText = (): string => [
  "# Lens and Nexus: the parts, and how a message travels through them", "", ...Object.values(PARTS).map(part => `- ${part.name} (${part.note}): ${part.says}`),
  ...told.ways.flatMap(way => ["", `## ${way.name}`, ...way.steps.map(({ id, says }, at) => `${at + 1}. ${PARTS[id]?.name ?? "Agent"}: ${says}`)]),
  ...Object.entries(WITHOUT).flatMap(([name, { stops, stays, also }]) => ["", `## Without ${name}`, `Stops: ${stops}`, `Goes on: ${stays}`, ...(also ? [also] : [])]),
].join("\n");
