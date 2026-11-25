// The trace the lane inbox leaves in an agent's conversation (card T-248,
// screen 9): where the agent received Nexus messages, one hairline mark with
// an inbox glyph, who, how many and when. Without it you cannot tell what the
// agent knew when it wrote its next paragraph. It is a door into the inbox,
// not a second place to read: clicking it opens the inbox on exactly those
// items, outlined.
import { createContext, useContext, useState } from "react";
import { Inbox } from "lucide-react";
import type { SpecialChatRowRendererProps } from "@/ui/features/chat/rendering/chatRenderTypes";
import { Identicon } from "./identicon";
import { exactTime, inboxTime, traceLabel, traceSenders, type InboxCategory } from "./laneInbox";
import "./laneInbox.css";

export const NEXUS_INBOX_TRACE_KIND = "nexus_inbox_trace";

export type InboxTraceItem = { id: string; from: string; category: InboxCategory };
export type InboxTraceMetadata = { items: InboxTraceItem[]; when: number };

/** What the lane's inbox offers to rows drawn inside its conversation. */
export type LaneInboxController = {
  /** Open the inbox on these items, outlined. */
  openOn(ids: readonly string[], when: number | null): void;
  /** The items the open inbox was opened on from a trace, if any. */
  tracedIds: ReadonlySet<string> | null;
  /** An item's time as the inbox shows it (the Gateway's), or null. */
  timeOf?(id: string): number | null;
};

export const LaneInboxContext = createContext<LaneInboxController | null>(null);

const TRACE_AVATARS = 3;

function traceOf(metadata: Record<string, unknown> | undefined): InboxTraceMetadata | null {
  const value = metadata?.inboxTrace as Partial<InboxTraceMetadata> | undefined;
  if (!value || !Array.isArray(value.items) || !value.items.length) return null;
  return { items: value.items, when: typeof value.when === "number" ? value.when : 0 };
}

export function InboxTraceTurn({ metadata }: SpecialChatRowRendererProps) {
  const inbox = useContext(LaneInboxContext);
  const [tip, setTip] = useState(false);
  const trace = traceOf(metadata);
  if (!trace) return null;
  const owner = typeof metadata?.laneOwner === "string" ? metadata.laneOwner : "";
  const label = traceLabel(owner, trace.items);
  const senders = traceSenders(trace.items);
  const ids = trace.items.map((item) => item.id);
  // The Gateway's time of the newest item here, as the inbox shows it; the
  // turn's own time is when Lens received it, never shown as the message's.
  const times = ids.map((id) => inbox?.timeOf?.(id) ?? null).filter((time): time is number => time !== null);
  const when = times.length ? Math.max(...times) : null;
  const on = !!inbox?.tracedIds && ids.some((id) => inbox.tracedIds!.has(id));
  return (
    <div className="nx-inbox-trace" data-testid="nexus-inbox-trace" data-on={on ? "true" : undefined}>
      <span className="nx-inbox-trace-line" aria-hidden="true" />
      <button
        type="button"
        className="nx-inbox-trace-chip"
        aria-label={`${label}. Open them in the inbox.`}
        onClick={() => inbox?.openOn(ids, when)}
        onMouseEnter={() => setTip(true)}
        onMouseLeave={() => setTip(false)}
        onFocus={() => setTip(true)}
        onBlur={() => setTip(false)}
      >
        <Inbox aria-hidden="true" className="nx-inbox-trace-glyph" />
        <span className="nx-inbox-trace-avatars" aria-hidden="true">
          {senders.slice(0, TRACE_AVATARS).map(({ from }) => (
            <Identicon key={from} name={from} className="nx-inbox-trace-avatar" />
          ))}
        </span>
        <span className="nx-inbox-trace-count">{trace.items.length}</span>
        {when !== null ? <span className="nx-inbox-trace-when" title={exactTime(when)}>{inboxTime(when)}</span> : null}
      </button>
      <span className="nx-inbox-trace-line" aria-hidden="true" />
      {tip ? (
        <div className="nx-inbox-trace-tip" role="tooltip">
          <span>{label}</span>
          <span className="nx-inbox-trace-tip-who">
            {senders.map(({ from, count }) => (
              <span key={from} className="nx-inbox-trace-tip-sender">
                <Identicon name={from} className="nx-inbox-trace-avatar" />
                {from} {count}
              </span>
            ))}
          </span>
        </div>
      ) : null}
    </div>
  );
}
