import { Bot, CircleDot, MessageSquare } from "lucide-react";
import { useMemo } from "react";
import { useChatPort } from "@/stores/session/sessions";
import type { ChatMessage } from "@/lib/types";
import type { AuxLaneTurn } from "@/ports/chat/ChatPort";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { PretextText } from "@/ui/components/PretextText";
import { EmptyState } from "@/ui/design/patterns";

type LaneTimelineItem =
  | { kind: "turn"; key: string; at: number; turn: AuxLaneTurn }
  | { kind: "message"; key: string; at: number; message: ChatMessage };

export function AuxLaneSurface({ pane }: PaneContributionRenderProps) {
  const { auxLaneState } = useChatPort();
  const requestedLane = typeof pane.params?.laneId === "string" ? pane.params.laneId : null;
  const lanes = useMemo(
    () => Object.values(auxLaneState).sort((a, b) => b.updatedAt - a.updatedAt),
    [auxLaneState],
  );
  const lane = requestedLane
    ? (auxLaneState[requestedLane] ?? lanes[0])
    : lanes[0];

  // Messages own the transcript; turn rows are the activity log. A completed
  // turn carries the same content as its lane message (the entries merge by
  // turn id), so suppress turn content the messages already display.
  const { timeline, messageContents } = useMemo(() => {
    if (!lane) {
      return { timeline: [] as LaneTimelineItem[], messageContents: new Set<string>() };
    }
    const seenContent = new Set(
      lane.messages.map((message) => message.content).filter(Boolean),
    );
    const items: LaneTimelineItem[] = [
      ...lane.turns.map((turn) => ({
        kind: "turn" as const,
        key: `turn:${turn.id}`,
        at: turn.timestamp,
        turn,
      })),
      ...lane.messages.map((message) => ({
        kind: "message" as const,
        key: `message:${message.id}`,
        at: message.timestamp,
        message,
      })),
    ];
    return { timeline: items.sort((a, b) => a.at - b.at), messageContents: seenContent };
  }, [lane]);

  return (
    <section className="lens-aux-lane-surface">
      <header className="lens-aux-lane-header u-row u-gap-3">
        <div className="lens-aux-lane-icon u-center u-shrink-0">
          <Bot className="lens-chat-status-icon" />
        </div>
        <div className="u-min-w-0 u-flex-1">
          <h2 className="lens-aux-lane-title">{lane?.laneId ?? "Auxiliary"}</h2>
          <div className="lens-aux-lane-subtitle u-truncate">
            {lane?.agentId ?? "waiting for lane activity"}
          </div>
        </div>
        {lane ? <span className="lens-aux-lane-status">{lane.status}</span> : null}
      </header>
      <div className="lens-aux-lane-body u-stack u-gap-3">
        {lane ? (
          <>
            {timeline.map((item) =>
              item.kind === "message" ? (
                <div key={item.key} className="lens-aux-lane-message">
                  <div className="lens-aux-lane-turn-head u-row u-gap-2">
                    <MessageSquare className="lens-chat-status-icon" />
                    <span>{item.message.role}</span>
                  </div>
                  <PretextText
                    as="div"
                    mode="wrap"
                    text={item.message.content}
                    className="lens-aux-lane-text"
                  />
                </div>
              ) : (
                <div key={item.key} className="lens-aux-lane-turn">
                  <div className="lens-aux-lane-turn-head u-row u-gap-2">
                    <CircleDot className="lens-chat-status-icon" />
                    <span>{item.turn.phase}</span>
                    <span className="lens-aux-lane-turn-kind">{item.turn.kind}</span>
                  </div>
                  {item.turn.content && !messageContents.has(item.turn.content) ? (
                    <PretextText
                      as="div"
                      mode="wrap"
                      text={item.turn.content}
                      className="lens-aux-lane-text"
                    />
                  ) : null}
                </div>
              ),
            )}
            {timeline.length === 0 ? (
              <EmptyState
                className="lens-aux-lane-empty"
                body="No lane activity yet."
              />
            ) : null}
          </>
        ) : (
          <EmptyState
            className="lens-aux-lane-empty"
            body="No auxiliary lane mounted."
          />
        )}
      </div>
    </section>
  );
}
