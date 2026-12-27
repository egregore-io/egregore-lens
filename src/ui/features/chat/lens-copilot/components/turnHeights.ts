import type { CodexTurn } from "../../history/types";
import { estimateTurnHeightPx } from "./messageViewLogic";

/** How high each turn of a chat was drawn at one width, for the next time it is drawn. */
export type TurnHeights = Map<string, number>;

const MAX_CHATS = 24;
const MAX_TURNS = 2000;
const chats = new Map<string, TurnHeights>();

export function turnHeights(key: string): TurnHeights {
  const known = chats.get(key) ?? new Map<string, number>();
  chats.delete(key);
  chats.set(key, known);
  if (chats.size > MAX_CHATS) chats.delete(chats.keys().next().value!);
  return known;
}

export function rememberTurnHeight(heights: TurnHeights, turnKey: string, height: number): void {
  // What is hidden has no height.
  if (!(height > 0)) return;
  heights.delete(turnKey);
  heights.set(turnKey, height);
  if (heights.size > MAX_TURNS) heights.delete(heights.keys().next().value!);
}

const guesses = new WeakMap<CodexTurn, { width: number; clampLongUser: boolean; height: number }>();

/** As it was drawn before, else a guess from its text. */
export function expectedTurnHeight(
  heights: TurnHeights,
  turn: CodexTurn,
  width: number,
  clampLongUser = false,
): number {
  const drawn = heights.get(turn.key);
  if (drawn !== undefined) return drawn;
  const guess = guesses.get(turn);
  if (guess?.width === width && guess.clampLongUser === clampLongUser) return guess.height;
  const height = estimateTurnHeightPx(turn, width, Infinity, { clampLongUser });
  guesses.set(turn, { width, clampLongUser, height });
  return height;
}
