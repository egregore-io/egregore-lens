import { toast } from "@/stores/toasts";
import { useRef, useState } from "react";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentEntryView, CommentsPort, CommentThreadView } from "@/ports/comments/CommentsPort";
import type { OwnerPolicy } from "@/threads/recipients";
import { unsentComments } from "@/threads/unsent";
import { humanErrorMessage } from "@/lib/humanErrors";
import { allTargetsOf } from "./sendComment";
import { notSentComment, sendFileComments, withReplyParents, type UnsentFileComment } from "./sendFileComments";

type Discussion = { thread: CommentThreadView; entries: readonly CommentEntryView[]; olderEntries: number | null };

/** The person's saved comments that nobody has, in the order written. */
const unsentOf = (entries: readonly CommentEntryView[]) => unsentComments(entries, (entry) => entry.provenance === "local"
  ? { number: entry.number, body: entry.body, answers: entry.delivery.map(({ state }) => state) } : null);

/** Every comment of it, also the ones that the panel has not read yet. */
async function allEntries(port: CommentsPort, { thread, entries, olderEntries }: Discussion) {
  const all = [...entries];
  for (let olderThan = olderEntries; olderThan !== null;) {
    const page = await port.listEntries(thread.id, { olderThan, limit: 50 });
    all.unshift(...page.entries);
    olderThan = page.olderEntries !== null && page.olderEntries < olderThan ? page.olderEntries : null;
  }
  return all;
}

/** Resolves a discussion, and asks first when a comment in it was never sent to the one it is for. */
export function useResolveWithUnsent({ port, delivery, ownerPolicy, asksAlways, close }: {
  port: CommentsPort | null;
  /** Absent: nothing can be sent from here, so nothing is asked. */
  delivery: CommentDelivery | null;
  ownerPolicy: OwnerPolicy;
  /** Its comments wait for a Send of their own, also while they are for nobody yet. */
  asksAlways: boolean;
  close: (threadId: string) => Promise<unknown>;
}) {
  const [asked, setAsked] = useState<{ threadId: string; count: number; items: UnsentFileComment[]; to: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const running = useRef(false);
  const owners = [allTargetsOf(delivery).find(({ linkId }) => linkId === delivery?.ownerLinkId)?.label, delivery?.ownerLabel, delivery?.ownerId];

  const resolve = async (discussion: Discussion) => {
    const { thread } = discussion;
    if (asked?.threadId === thread.id) return setAsked(null);
    let entries = discussion.entries;
    let items: UnsentFileComment[] = [];
    if (port && delivery) {
      try {
        if (discussion.olderEntries !== null) entries = await allEntries(port, discussion);
        items = unsentOf(entries).map((entry) => ({ thread, entry }));
        if (items.length) items = await withReplyParents(port, items);
      } catch (error) {
        // What cannot be read cannot be asked about. The discussion stays as it is.
        setAsked({ threadId: thread.id, count: Math.max(1, items.length), items, to: false });
        setProblem(humanErrorMessage(error, "Lens could not read all comments here."));
        return;
      }
    }
    const to = items.some((item) => notSentComment(item, delivery, owners, ownerPolicy)?.to.length);
    if (!items.length || !(to || asksAlways)) return void await close(thread.id);
    setProblem(null);
    setAsked({ threadId: thread.id, count: items.length, items, to });
  };
  const sendAndClose = async () => {
    if (!asked || !port || !delivery || running.current) return;
    running.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const results = await sendFileComments({ port, delivery, items: asked.items, ownerLabels: owners, ownerPolicy });
      const pending = results.flatMap(result => result.pending ?? []);
      if (pending.length) {
        // A newly opened dialog will read the saved receipts. Never retry an
        // entire comment when one of its recipients may already have it.
        setAsked(null);
        const refused = results.flatMap(result => [
          ...result.failed.map(({ label, error }) => `Not sent to @${label}: ${error}`), ...result.unreachable,
        ]);
        toast({ kind: refused.length ? "error" : "info", message: [
          `Delivery unconfirmed for ${[...new Set(pending)].map(name => "@" + name).join(", ")}. The thread stays open.`,
          ...refused,
        ].join(" ") });
        return;
      }
      const left = results.filter(({ sent }) => !sent.length);
      if (left.length) {
        const why = [...new Set(left.flatMap(({ failed, unreachable }) => [...failed.map(({ label, error }) => `Not sent to @${label}: ${error}`), ...unreachable]))];
        const ids = left.map(({ entryId }) => entryId);
        setAsked({ ...asked, count: left.length, items: asked.items.filter(({ entry }) => ids.includes(entry.id)) });
        setProblem(why.join(" ") || "It is for nobody yet. Name someone with @.");
        return;
      }
      setAsked(null);
      await close(asked.threadId);
    } catch (error) {
      setProblem(humanErrorMessage(error, "Could not send it."));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return {
    asked, busy, problem, resolve, sendAndClose,
    // Why nobody can be reached, where that is known.
    blocked: asked && !asked.to ? (!allTargetsOf(delivery).length && delivery?.unavailableReason?.replace(/\.$/, "")) || "Nobody can get it now" : undefined,
    closeUnsent: () => {
      if (!asked) return;
      setAsked(null);
      void close(asked.threadId);
    },
    cancel: () => setAsked(null),
  };
}
