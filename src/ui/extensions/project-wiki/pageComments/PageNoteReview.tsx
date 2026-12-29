// Drafts live with the page editor until a person submits a review. Each submitted
// note becomes a normal file comment. Each recipient gets the normal C40 receipt.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";
import type { CommentFilePlacement } from "@/ports/comments/CommentsPort";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { Button } from "@/ui/design/primitives";
import {
  allTargetsOf,
  CommentRecipientPicker,
  DiscussionBox,
  mentionTargetsOf,
  resolveCommentRecipients,
  saveComment,
  sendComment,
  useDiscussionDraft,
  type CommentMentionControl,
} from "./commentsDoor";
import type { PageCommentsController } from "./usePageComments";

type Note = {
  body: string;
  files?: readonly AttachmentRef[];
  source: string;
  placement: CommentFilePlacement;
  recipient: string;
  recipients: string[];
  requestId?: string;
  thread?: string;
  entry?: string;
  accepted?: string[];
  error?: string;
};
export type NoteReview = {notes: Note[]; busy: boolean};
const EMPTY: NoteReview = {notes: [], busy: false};
const HERE = "local";

function keyOf(target: CommentDeliveryTarget) {
  return JSON.stringify([target.linkId, target.recipient.projectId, target.recipient.source,
    target.recipient.kind, target.recipient.targetId, target.direct?.gatewayUrl, target.direct?.agentId]);
}

export function useReview({draftStore,projectId,pagePath}: PageCommentsController) {
  const key = JSON.stringify([projectId,pagePath]);
  const get = () => draftStore.review(key) ?? EMPTY;
  const review = useSyncExternalStore(draftStore.subscribe, get, get);
  return {review, get, update: (next:NoteReview) => draftStore.setReview(key, next)};
}

function targets(c:PageCommentsController) {
  return allTargetsOf(c.panelDelivery).filter(t => t.state === "online" || t.state === "offline");
}

function displayPmLinkId(c: PageCommentsController): string | null {
  return c.delivery?.projectManagerLinkId ?? c.panelDelivery?.displayProjectManagerLinkId ?? null;
}

function resolve(c:PageCommentsController, recipient:string, body:string) {
  const selected = targets(c).find(t => keyOf(t) === recipient);
  const delivery = c.panelDelivery;
  if (!delivery || !selected) return null;
  const addressing = resolveCommentRecipients({...delivery,ownerLinkId:selected.linkId,
    ownerId:selected.recipient.targetId,ownerLabel:selected.label}, body, undefined, "required");
  return addressing.unreachable.some(item => item.role === "owner" && item.peerSkipped) ||
    (addressing.recipients[0] && keyOf(addressing.recipients[0].target) === recipient)
    ? {addressing,delivery} : null;
}

function bind(c:PageCommentsController,recipient:string,body:string) {
  const resolved = resolve(c,recipient,body);
  return resolved?.addressing.recipients.map(r => keyOf(r.target)) ?? [];
}

export function NoteComposer({controller:c,placement}: {
  controller:PageCommentsController; placement:CommentFilePlacement;
}) {
  const {review,get,update} = useReview(c);
  const [source] = useState(c.source);
  const draftKey = JSON.stringify([c.pagePath,placement.startLine,placement.endLine,placement.quote ?? ""]);
  const draft = useDiscussionDraft(c.port ?? null,draftKey);
  const body = draft.text;
  const defaultRecipient = c.shownOwnerTarget ? keyOf(c.shownOwnerTarget) :
    c.shownOwnership?.owner?.kind === "human" ? HERE : "";
  const [choice, choose] = useState<string>();
  const recipient = choice ?? defaultRecipient;
  const resolved = resolve(c,recipient,body);
  const availableTargets = targets(c);
  const pmLinkId = displayPmLinkId(c);
  const mentionControl = useMemo<CommentMentionControl | null>(() => {
    const delivery = c.panelDelivery;
    if (!delivery) return null;
    const candidates = mentionTargetsOf({
      ...delivery,
      ...(pmLinkId ? { displayProjectManagerLinkId: pmLinkId } : {}),
    }).map((row) => row.candidate);
    if (!candidates.length) return null;
    return {
      candidates,
      reachOf: () => ({ notified: true, reason: null }),
    };
  }, [c.panelDelivery, pmLinkId]);
  const write = (next:string) => {
    if (choice === undefined && defaultRecipient) choose(defaultRecipient);
    draft.setText(next);
  };
  const ready = c.source === source && !review.busy &&
    (recipient === HERE || (resolved && resolved.addressing.unreachable.every(item => item.peerSkipped)));
  async function stage(text:string, files:readonly AttachmentRef[]) {
    if (!ready || get().busy) return false;
    const note = {placement,source,body:text,...(files.length && {files}),recipient,recipients:bind(c,recipient,body)};
    update({notes:[...get().notes,note],busy:false});
    c.close();
    return true;
  }
  return <aside className="lens-note-review" aria-label="New review note">
    <strong>Comment on lines {placement.startLine}–{placement.endLine}</strong>
    <q>{placement.quote || placement.anchor}</q>
    <CommentRecipientPicker
      ariaLabel="Recipient"
      value={recipient}
      localValue={HERE}
      targets={availableTargets}
      keyOf={keyOf}
      pmLinkId={pmLinkId}
      onChange={choose}
    />
    {resolved?.addressing.recipients.filter(r => r.role !== "owner").map(({target})=><small key={keyOf(target)}>Also @{target.label}</small>)}
    {resolved?.addressing.unreachable.map(item => <small key={item.name}>{item.reason}</small>)}
    {source !== c.source && <p role="alert">This page changed. Select the passage again.</p>}
    <DiscussionBox port={c.port ?? null} draft={{...draft,setText:write}} draftKey={draftKey} label="Review note" placeholder="Add a note…"
      saveText="Add to review" saveTitle="Add to review" busy={!ready} mentions={mentionControl} focused
      onSave={stage} onCancel={c.close} />
  </aside>;
}

const CHANGED = "Page changed. Review the passage again before sending.";
function drift(note:Note, source:string) {
  if (source === note.source) return "";
  const {startLine,endLine} = note.placement;
  const text = note.source.split("\n").slice(startLine-1,endLine).join("\n");
  const matches = text ? source.split(text).length-1 : 0;
  return matches === 1 ? "Passage moved or page edited." : matches ? "Passage now ambiguous." : "Passage changed or removed.";
}

function destination(note:Note, current:PageCommentsController) {
  const next = resolve(current,note.recipient,note.body);
  if (!next || next.addressing.unreachable.some(item => !item.peerSkipped) ||
    JSON.stringify(bind(current,note.recipient,note.body)) !== JSON.stringify(note.recipients)) return null;
  return next;
}

async function submit(note:Note, getCurrent:()=>PageCommentsController|null) {
  const initial = getCurrent();
  const port = initial?.port;
  const path = initial?.pagePath;
  if (!initial || !port || !path || !initial.readRevision) throw new Error("Reopen this page before sending.");
  if (await initial.readRevision() !== note.source) throw new Error(CHANGED);
  function ensure() {
    const c = getCurrent();
    if (!c || c.pagePath !== path || c.port !== port || c.source !== note.source ||
      c.projectId !== initial?.projectId || (c.comments.projectId && c.comments.projectId !== c.projectId)) {
      throw new Error(CHANGED);
    }
    if (note.recipient !== HERE && !destination(note,c)) throw new Error("Recipients changed. Choose again.");
    return c;
  }
  const current = ensure();
  if (!note.thread) {
    const subject = {kind:"file" as const,path,placement:note.placement,
      ...(current.subjectProjectId && {projectId:current.subjectProjectId})};
    if (port.openWithEntry) {
      const requestId = note.requestId ??= crypto.randomUUID();
      const saved = note.files
        ? await port.openWithEntry(subject, note.body, requestId, undefined, note.files)
        : await port.openWithEntry(subject, note.body, requestId);
      note.thread = saved.thread.id;
      note.entry = saved.entry.id;
    } else note.thread = (await port.openThread(subject)).id;
  }
  ensure();
  if (!note.entry) note.entry = (await saveComment(port,note.thread,note.body,note.files ?? [])).id;
  current.comments.refresh();
  if (note.recipient === HERE) return;
  const {delivery,addressing} = destination(note,ensure())!;
  const recipients = addressing.recipients.filter(({target}) => !note.accepted?.includes(keyOf(target)));
  // Send keys stay bound to the same comment and recipient. A retry is an
  // explicit click, only for recipients without a successful Nexus receipt.
  const outcomes = await sendComment({port, delivery:{...delivery, send: async (target,message) => {
    const now = destination(note,ensure())!;
    const exact = now.addressing.recipients.find(r => keyOf(r.target) === keyOf(target));
    if (!exact) throw new Error("Recipient changed.");
    return now.delivery.send(exact.target,message);
  }},entryId:note.entry,addressing:{recipients,unreachable:[]}});
  const accepted = new Set(note.accepted);
  outcomes.forEach((o,i) => {if (o.ok) accepted.add(keyOf(recipients[i]!.target));});
  note.accepted = [...accepted];
  const errors = outcomes.flatMap(o => o.ok ? [] : [o.label+" · "+o.error]);
  if (errors.length) throw new Error(errors.join(" · "));
}

export function ReviewTray({controller:c}:{controller:PageCommentsController}) {
  const {review,get,update} = useReview(c);
  const current = useRef<PageCommentsController|null>(c);
  current.current = c;
  useEffect(()=>{ current.current=c; return ()=>{ current.current=null; }; },[c]);
  const {notes,busy} = review;
  if (!notes.length) return null;
  const stale = notes.some(note => drift(note,c.source) || (note.recipient !== HERE && !destination(note,c)));
  function change(index:number,recipient?:string) {
    if (get() !== review || busy) return;
    const next = notes.slice();
    if (recipient === undefined) next.splice(index,1);
    else {
      const note = notes[index]!;
      next[index] = {...note,recipient,recipients:bind(c,recipient,note.body),error:undefined};
    }
    update({notes:next,busy:false});
  }
  async function send() {
    if (get() !== review || busy || stale) return;
    update({notes,busy:true});
    const failed:Note[] = [];
    for (const original of notes) {
      const note = {...original};
      try { await submit(note,()=>current.current); }
      catch (e) { failed.push({...note,error:humanErrorMessage(e, "Unable to send comment.")}); }
    }
    update({notes:failed,busy:false});
  }
  return <section className="lens-note-review lens-note-tray" aria-label="Review drafts">
    {notes.map((note,i)=><div key={i}>
      <span>Lines {note.placement.startLine}–{note.placement.endLine}</span>
      <strong>{note.body || note.files?.map(({name}) => name).join(", ")}</strong>
      <CommentRecipientPicker
        ariaLabel={"Recipient for note " + (i + 1)}
        value={note.recipient}
        localValue={HERE}
        disabled={busy || !!note.entry}
        targets={targets(c)}
        keyOf={keyOf}
        pmLinkId={displayPmLinkId(c)}
        onChange={(next) => change(i, next)}
      />
      <Button variant="ghost" size="sm" disabled={busy} onClick={()=>change(i)}>{note.entry ? "Dismiss" : "Discard"}</Button>
      {(note.error || drift(note,c.source)) && <p role="alert">{drift(note,c.source) || note.error}</p>}
      {note.recipient !== HERE && !destination(note,c) && <p role="alert">Recipient unavailable or changed.</p>}
    </div>)}
    <Button size="sm" variant="primary" disabled={busy || stale} onClick={send}>
      {busy ? "Saving…" : notes.some(n => n.error) ? "Retry unsent" :
        notes.every(n => n.recipient===HERE) ? "Save here" : "Send "+notes.length+" together"}
    </Button>
  </section>;
}
