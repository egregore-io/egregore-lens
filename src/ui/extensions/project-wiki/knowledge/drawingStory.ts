import texts from "./drawingTexts.json";

type Told = { id: string; says: string; carries: string };
const told = texts as unknown as { parts: Record<string, { name: string; note: string; says: string }>; ways: { name: string; steps: Told[] }[]; without: Record<string, { stops: string; stays: string; also?: string }> };
export const WITHOUT = told.without;
export const PARTS = told.parts;

/** The drawing in words, for whoever reads without a screen: a model, a search, a terminal. */
export const drawingAsText = (): string => [
  "# Lens and Nexus: the parts, and how a message travels through them", "", ...Object.values(PARTS).map(part => `- ${part.name} (${part.note}): ${part.says}`),
  ...told.ways.flatMap(way => ["", `## ${way.name}`, ...way.steps.map(({ id, says }, at) => `${at + 1}. ${PARTS[id]?.name ?? "Agent"}: ${says}`)]),
  ...Object.entries(WITHOUT).flatMap(([name, { stops, stays, also }]) => ["", `## Without ${name}`, `Stops: ${stops}`, `Goes on: ${stays}`, ...(also ? [also] : [])]),
].join("\n");
