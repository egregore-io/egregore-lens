// The agents one can write to from anywhere in Lens. The plugin that knows
// them registers here; Lens itself knows no agent program.
import type { ReactNode } from "react";
import { createContext, useSyncExternalStore } from "react";
import type { LucideIcon } from "lucide-react";

export type ReachableAgent = Readonly<{
  /** The same agent across its restarts. */
  key: string;
  /** Another one each time it is started anew. */
  seat: string;
  gatewayUrl?: string | null;
  sourceEpoch?: number;
  name: string;
  agentId: string | null;
  seed: string;
  working: boolean;
  offline: boolean;
  /** "Working", "Quiet", "Offline" and the like. */
  state: string;
}>;

/** An answer to the person, or something of theirs that failed or stopped. */
export type AgentNotice = Readonly<{
  key: string;
  kind: "answer" | "failed";
  agentKey: string;
  agentId: string | null;
  name: string;
  seed: string;
  /** What is said about it. For an answer its first words, where they are known. */
  text: string;
  at: number;
}>;


/** What the person is looking at alongside a chat. */
export type DockedChatContext = Readonly<{
  icon?: LucideIcon;
  words: string;
  title: string;
  link: string;
}>;

/** Given to the chats that stand beside a window: what that window shows. */
export const LookedAtContext = createContext<DockedChatContext | null>(null);

/** The chat in the corner. */
export type DockedChatProps = Readonly<{
  agentKey: string;
  seat?: string;
  gatewayUrl: string | null;
  sourceEpoch: number;
  active: boolean;
  lookedAt: DockedChatContext | null;
}>;

export type AgentReach = Readonly<{
  /**
   * Those at work first. `recent`: the keys of the agents the person wrote to
   * last; it may be read from the agents' program only while it is `wanted`.
   */
  useAgents(wanted: boolean): Readonly<{ agents: readonly ReachableAgent[]; recent: readonly string[] }>;
  /** False: this agent, or this Gateway, is not known here. */
  openChat(key: string, gatewayUrl?: string | null): boolean;
  /** The same for one of whom only the name is known. False too when two have that name. */
  openChatNamed(name: string, gatewayUrl?: string | null): boolean;
  /** The one way to dock a chat: the layout decides which right rail it goes to. The draft stays with its conversation. */
  dockChat(key: string): boolean;
  renderDockedChat?(props: DockedChatProps): ReactNode;
  notices: Readonly<{
    getSnapshot(): readonly AgentNotice[];
    subscribe(listener: () => void): () => void;
    /** They were seen and are gone. */
    dismiss(keys: readonly string[]): void;
  }>;
}>;

let reach: AgentReach | null = null;
const listeners = new Set<() => void>();
const NONE: readonly AgentNotice[] = Object.freeze([]);
const notify = () => { for (const listener of [...listeners]) listener(); };

export function registerAgentReach(next: AgentReach) {
  reach = next;
  notify();
  return () => {
    if (reach !== next) return;
    reach = null;
    notify();
  };
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The chat with an agent known by its id, or only by its name, where the plugin that runs it has one. */
export function openReachableChat({ name, agentId, node, gatewayUrl }: { name?: string | null; agentId?: string | null; node?: string | null; gatewayUrl?: string | null }): boolean {
  if (!reach) return false;
  if (!agentId) return Boolean(name) && reach.openChatNamed(name!, gatewayUrl);
  const at = node?.trim().toLowerCase();
  return reach.openChat(at ? `${agentId}@${at}` : agentId, gatewayUrl);
}

export const useAgentReach = () => useSyncExternalStore(subscribe, () => reach, () => null);

export function useAgentNotices(from: AgentReach | null): readonly AgentNotice[] {
  return useSyncExternalStore(from?.notices.subscribe ?? subscribe, from?.notices.getSnapshot ?? (() => NONE), () => NONE);
}
