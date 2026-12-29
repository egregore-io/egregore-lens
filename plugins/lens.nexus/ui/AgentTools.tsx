import { type ReactNode } from "react";
import { type NexusMember, type NexusRuntime } from "./model";
import type { NexusUi } from "./runtime";
import type { AgentChatTarget } from "./agentSessionFacts";
import { ChatHeaderCard } from "./ChatHeaderCard";
import "./agentTools.css";

export type AgentToolsSource = {
  ui: NexusUi;
  laneKey: string;
  offline: boolean;
  openBrief: () => void;
  target?: AgentChatTarget;
  frameKey?: string | null;
};
type Props = {
  details?: ReactNode;
  source: AgentToolsSource;
  owner: string;
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  shellOpen?: boolean;
  shellWaiting?: boolean;
  onOpenShell?: () => void;
};

export function AgentTools(props: Props) {
  const target: AgentChatTarget = props.source.target ?? {
    laneKey: props.source.laneKey,
    agentId: props.member?.agentId ?? null,
    sessionId: props.member?.sessionId ?? null,
    name: props.member?.name ?? null,
  };
  return (
    <ChatHeaderCard
      ui={props.source.ui}
      target={target}
      owner={props.owner}
      frameKey={props.source.frameKey ?? null}
      details={props.details}
      openBrief={props.source.openBrief}
      onOpenShell={props.onOpenShell}
    />
  );
}
