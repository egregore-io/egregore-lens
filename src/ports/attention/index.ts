import type { ReactNode } from "react";
import type { ControlRequestContract } from "@/ui/workbench/contracts/types";

export type WaitingAgentRuleOffer = {
  requestId: string;
  projectId: string;
  toolId: string;
  actionDigest: string;
  commandLabel?: string;
  confirm(): Promise<{
    status: "no_match" | "busy" | "unavailable" | "answered" | "already_settled" | "delivery_unknown";
    ruleSaved: boolean;
    ruleId?: string;
  }>;
};

/** Display metadata and the original, source-bound responder for a live offer. */
export type WaitingAgentRequest = {
  key: string;
  kind: "command" | "edit" | "question" | "form" | "sign-in" | "permission";
  title: string;
  agent: {
    name: string;
    seed?: string;
    parent?: { name: string; seed?: string };
    harnessLabel: string;
    harnessMark?: ReactNode;
  };
  /** Provider-attributed Lens project. Unscoped offers use their exact runtime link. */
  projectId: string | null;
  project?: { name: string; glyph?: ReactNode; color?: string | null };
  runtimeLink?: { kind: string; source: string; targetId: string };
  openedAtMs: number;
  workingDirectory?: string;
  lastMessage?: string;
  steps?: readonly { kind: "agent" | "tool" | "user"; text: string }[];
  contextTiming?: "recent";
  control: ControlRequestContract;
  quickActions?: { allow?: string; deny?: string };
  /** Provider choices in display order, without synthetic cancellation. */
  toastActions?: readonly string[];
  /** The host may supply the Lens project proven by the current presentation. */
  /** Focuses the chat where it is open; `inRail` brings it into the right rail. */
  openLane?(linkedProjectId?: string, inRail?: true): void;
  ruleOffer?: WaitingAgentRuleOffer;
};

export type WaitingAgentSource = {
  /** Current pending offers only. An unchanged snapshot retains its identity. */
  getSnapshot(): readonly WaitingAgentRequest[];
  subscribe(listener: () => void): () => void;
};

/** An agent that cannot go on until the person does something about it (item 4):
 * its harness sits on a setup or sign-in screen, or it is alive but takes no
 * input. Health only: nothing here answers on the person's behalf. */
export type AgentHealthAlert = {
  key: string;
  kind: "setup" | "unreachable";
  /** One line, such as "peer needs setup in its terminal". */
  title: string;
  detail?: string;
  agent: WaitingAgentRequest["agent"];
  runtimeLink?: { kind: string; source: string; targetId: string };
  /** When Lens first saw this state (the roster gives no time for it). */
  sinceMs: number;
  /** Open the agent's own lane, where its terminal is. */
  open?(): void;
};

export type AgentHealthSource = {
  getSnapshot(): readonly AgentHealthAlert[];
  subscribe(listener: () => void): () => void;
};
