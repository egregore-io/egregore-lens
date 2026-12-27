import { useSyncExternalStore } from "react";

/** Where the person was before a card brought them into a chat. */
export type ChatOrigin = Readonly<{ title: string; back(): void }>;

/** What waits in that chat, by all that is known of the place it came up at. */
export type WaitingQuestion = Readonly<{
  key: string;
  /** The message that asked. */
  messageId?: string | null;
  /** How the chat names it when no message is known: the number of a decision. */
  ref?: string | null;
  askedAt?: number | null;
  /** The question in its own words. */
  title?: string;
}>;

export type ChatPlace = Readonly<{
  agent: string;
  agentId: string | null;
  question: WaitingQuestion | null;
  /** The question was answered: it is no longer marked. */
  settled: boolean;
  origin: ChatOrigin | null;
  /** Another number for each way in: the same place can be gone to again. */
  landing: number;
}>;

let place: ChatPlace | null = null;
let landings = 0;
type Agent = Readonly<{ name: string; agentId?: string | null }>;
type ReadOrigin = (goingTo: Agent) => ChatOrigin | null;
let readOrigin: ReadOrigin | null = null;
const listeners = new Set<() => void>();

function publish(next: ChatPlace | null) {
  if (place === next) return;
  place = next;
  for (const listener of [...listeners]) listener();
}

export function subscribeChatPlace(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const readChatPlace = () => place;

/** The window's layout says where the person is now. One for each window. */
export function provideChatOrigin(read: ReadOrigin) {
  readOrigin = read;
  return () => { if (readOrigin === read) readOrigin = null; };
}

/** Opens a chat and keeps the place in it and the way back. False: nothing opened, nothing is kept. */
export function openChatAtPlace(
  { name, agentId }: Agent,
  question: WaitingQuestion | null,
  open: () => boolean,
): boolean {
  const before = place;
  const origin = readOrigin?.({ name, agentId }) ?? null;
  landings += 1;
  const next: ChatPlace = { agent: name, agentId: agentId?.trim() || null, question, settled: false, origin, landing: landings };
  publish(next);
  let opened = false;
  try {
    opened = open();
  } finally {
    if (!opened && place === next) publish(before);
  }
  return opened;
}

export const isChatOf = (at: ChatPlace, name: string, agentId?: string | null) =>
  at.agentId && agentId ? at.agentId === agentId : at.agent === name;

/** The question has its answer. The way back stays. */
export function settleChatPlace() {
  if (place && !place.settled) publish({ ...place, settled: true });
}

export function leaveChatPlace() {
  publish(null);
}

export function returnFromChat() {
  const origin = place?.origin;
  publish(null);
  origin?.back();
}

/** The place in this chat, while one was gone to. */
export function useChatPlace(name: string | null, agentId?: string | null): ChatPlace | null {
  const read = () => place && name && isChatOf(place, name, agentId) ? place : null;
  return useSyncExternalStore(subscribeChatPlace, read, () => null);
}
