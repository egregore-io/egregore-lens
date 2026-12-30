import { FAULTS, FLOW, isBack, isScreen, placeOf, type FlowNode, type Plan } from "./story";
import type { Inside } from "./state";

/** Where the boxes of a process stand, from top to bottom. */
export const MIDDLE = 150, ASIDE = 418, CHART_WIDTH = 512;
export type Box = Readonly<{ node: FlowNode; y: number; half: number }>;
const halfOf = (node: FlowNode) => (typeof node === "string" ? 15 : node.no ? 46 : 32);
export function boxesOf(nodes: readonly FlowNode[]): Readonly<{ boxes: readonly Box[]; height: number }> {
  let y = 34;
  const boxes = nodes.map((node, index) => { const half = halfOf(node); if (index) y += half + 40; const box = { node, y, half }; y += half; return box; });
  return { boxes, height: y + 26 };
}
/** What is lit, what is explained beside it, and which refusal the message has met. */
export function litIn(inside: Inside, plan: Plan, at: number, fault: string | null): Readonly<{ lit: number; hit: number; pick: number }> {
  const nodes = FLOW[inside.place][inside.direction], step = plan.steps[at], live = !isScreen(step.id) && placeOf(step.id) === inside.place && (isBack(plan, at) ? "back" : "in") === inside.direction;
  const hit = live && step.refused && fault && FAULTS[fault] ? nodes.findIndex(node => typeof node !== "string" && node.no?.fail === fault) : -1;
  const lit = hit >= 0 ? hit : live ? nodes.findIndex(node => typeof node !== "string" && node.part === step.id) : -1;
  return { lit, hit, pick: inside.pick ?? (lit >= 0 ? lit : nodes.findIndex(node => typeof node !== "string")) };
}
