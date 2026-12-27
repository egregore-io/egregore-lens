import { useState } from "react";
import type { MessageItem } from "../history/types";
import { lasted } from "./Steps";
import { InlineText } from "./tagCards";

const LONG = 360;

/** What the agent thought, in full or, when it is long, by its start until it is opened. */
export function Thought({ row, streaming }: { row: MessageItem; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  const text = row.content.trim();
  const took = row.metadata?.reasoning_duration_ms;
  const long = text.length > LONG || text.split("\n").length > 5;
  if (!text || row.renderKind === "provider_reasoning_opaque") {
    return <p className="lens-chat-thought">{streaming ? "Thinking" : "A thought that the model keeps to itself"}</p>;
  }
  return (
    <div className="lens-chat-thought" data-closed={long && !open ? "" : undefined}
      title={`About ${Math.max(1, Math.round(text.length / 4)).toLocaleString()} tokens`}>
      <InlineText text={text} />
      {long || typeof took === "number" ? (
        <span className="lens-chat-thought-end">
          {long ? <button type="button" className="lens-chat-quiet-button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button> : null}
          {typeof took === "number" && took >= 1000 ? <small>{lasted(took)}</small> : null}
        </span>
      ) : null}
    </div>
  );
}
