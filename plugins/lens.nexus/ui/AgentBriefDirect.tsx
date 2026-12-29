/** The last direct messages with the agent, beside what reached its session: the two are not the same. */
import { Identicon } from "@/ui/design/primitives";
import { ActionBoardCommentCard } from "./ActionBoardCommentCard";
import { clock } from "./AgentBriefParts";
import { useDmPreview } from "./dmPreview";
import type { NexusUi } from "./runtime";

/** Nexus has sent both seconds and milliseconds. */
const toMs = (stamp: number) => stamp < 1e11 ? stamp * 1000 : stamp;

export function AgentBriefDirect({ ui, name, live, gatewayUrl, faceOf }: {
  ui: NexusUi;
  name: string;
  /** Read only where the agent runs on this computer and Nexus answers. */
  live: boolean;
  gatewayUrl: string | null;
  faceOf: (name: string) => string;
}) {
  const preview = useDmPreview(ui, { name, enabled: live, gatewayUrl: live ? gatewayUrl : null });
  return (
    <section data-testid="nexus-brief-direct" aria-busy={preview.state === "loading" || undefined}>
      <h3 className="nx-brief-group-title">Direct messages</h3>
      {preview.state !== "ready" ? (
        <p className="nx-brief-note">{preview.state === "loading" ? "Reading recent messages…" : "Recent messages are not available here right now."}</p>
      ) : !preview.messages.length ? (
        <p className="nx-brief-note">No direct messages with {name} yet.</p>
      ) : preview.messages.map((message) => {
        const author = ui.memberForAgent(message.from)?.name ?? message.from;
        const time = <time dateTime={new Date(toMs(message.when)).toISOString()}>{clock(toMs(message.when))}</time>;
        // Lens passed this comment on. Nobody wrote it here as a message, so no face stands beside it.
        return message.comment ? (
          <div key={message.key} className="nx-brief-message"><span><ActionBoardCommentCard comment={message.comment} author={author} time={time} compact /></span></div>
        ) : (
          <div key={message.key} className="nx-brief-message">
            <Identicon seed={faceOf(message.from)} className="nx-brief-message-face" />
            <span><b>{author}</b> {time}<p>{message.body}</p></span>
          </div>
        );
      })}
    </section>
  );
}
