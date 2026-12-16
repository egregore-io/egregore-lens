import { createContext, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowUpRight } from "lucide-react";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { parseReplyMessage } from "@/ui/features/chat/quotes/chatReplies";
import { stripNexusAttachmentBlock } from "@/ui/features/chat/attachments/NexusAttachmentBlock";
import type { NexusConversationRow } from "../chatContract";
import { Identicon } from "../identicon";
import "./ConversationReplies.css";

type Parent = { id: string; author: string; text: string; count: number; reply?: () => void };
export const ConversationTools = createContext<{
  showReplies?: (parent: Parent) => void;
  brief?: () => void;
} | null>(null);

export function repliesFor(rows: readonly NexusConversationRow[], id: string) {
  return rows.flatMap(row => {
    if (row.tool || !row.body) return [];
    const { reply, body } = parseReplyMessage(stripNexusAttachmentBlock(row.body));
    return reply?.messageId === id ? [{row, body}] : [];
  });
}

export function ConversationReplies({ rows, brief, land, children }: {
  rows: readonly NexusConversationRow[];
  brief?: () => void;
  land: (rowId: string) => void;
  children: ReactNode;
}) {
  const [parent, setParent] = useState<Parent | null>(null);
  const tools = useMemo(() => ({ showReplies: setParent, brief }), [brief]);
  const replies = useMemo(() => parent ? repliesFor(rows, parent.id) : [], [parent, rows]);
  return <ConversationTools.Provider value={tools}>
    {children}
    {parent && createPortal(<ModalDialog title="Replies" closeOnOverlayMouseDown onClose={() => setParent(null)}
      overlayClassName="nx-modal-overlay" panelClassName="nx-modal-panel nx-reply-dialog" titlebarClassName="nx-modal-titlebar"
      bodyClassName="nx-reply-body"
      footer={parent.reply && <div className="nx-modal-actions"><button type="button" className="nx-btn nx-btn-primary"
        onClick={() => { setParent(null); parent.reply?.(); }}>Reply to {parent.author}</button></div>}>
      <article><Identicon name={parent.author}/><strong>{parent.author}</strong><p>{parent.text}</p></article>
      <h4>{Math.max(parent.count, replies.length)} {Math.max(parent.count, replies.length) === 1 ? "reply" : "replies"}</h4>
      {replies.map(({row, body}) => <article key={row.key}>
        <Identicon name={row.author}/><strong>{row.author}</strong>
        {row.when != null && <time>{new Date(row.when).toLocaleString()}</time>}
        <p>{body || "Attachment"}</p>
        <button type="button" onClick={() => {setParent(null); land(row.key);}}>Show in chat <ArrowUpRight size={14}/></button>
      </article>)}
      {replies.length < parent.count && <p>Some replies aren’t in the loaded conversation.</p>}
    </ModalDialog>, document.body)}
  </ConversationTools.Provider>;
}
