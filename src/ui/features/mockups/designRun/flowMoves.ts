import type { FlowMoves } from "./designRunFlow";

// Where the person put a run's directions on the canvas. A convenience of this window's profile:
// losing it only returns the directions to their places.
const PREFIX = "lens.mockups.flow.";
const MAX_MOVED = 200;
// Far beyond any flow: a damaged value cannot put a direction out of reach.
const FARTHEST = 50_000;
const within = (value: number) => Math.max(-FARTHEST, Math.min(FARTHEST, value));

export function readMoves(run: string): FlowMoves {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PREFIX + run) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).slice(0, MAX_MOVED).flatMap(([id, at]) => {
      const { x, y } = (at ?? {}) as { x?: unknown; y?: unknown };
      return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y) ? [[id, { x: within(x), y: within(y) }]] : [];
    }));
  } catch {
    return {};
  }
}

export function saveMoves(run: string, moves: FlowMoves): void {
  try {
    if (Object.keys(moves).length) localStorage.setItem(PREFIX + run, JSON.stringify(moves));
    else localStorage.removeItem(PREFIX + run);
  } catch {
    // A private window keeps the move until it closes.
  }
}
