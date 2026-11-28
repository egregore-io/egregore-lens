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
  /** The host may supply the Lens project proven by the current presentation. */
  openLane?(linkedProjectId?: string): void;
  ruleOffer?: WaitingAgentRuleOffer;
};

export type WaitingAgentSource = {
  /** Current pending offers only. An unchanged snapshot retains its identity. */
  getSnapshot(): readonly WaitingAgentRequest[];
  subscribe(listener: () => void): () => void;
};
