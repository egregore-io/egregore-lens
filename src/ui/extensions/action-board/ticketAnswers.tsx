import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTicketCloseAction } from "@/ui/extensions/host";
import { captureBoardIntent, type BoardIntent } from "./actionBoardColumns";
import { writeBoardTicket } from "./ActionBoardRowMenu";
import type { ActionItem } from "./actionBoardModel";

/** What the person answers in a ticket's own row, and how far it got. */
export type TicketAnswerState = Readonly<{
  answer: "yes" | "not-yet";
  item: ActionItem;
  intent: BoardIntent;
  /** Counts the times it was sent; the first Not yet only asks for the note. */
  sent: number;
  note: string;
  busy: boolean;
  /** The board refused Done for this ticket as it is now. */
  refused: boolean;
  error: string | null;
}>;

/** One answer on its way, through the same close path as every other place that closes a ticket. */
function AnswerRun({ state, items, report, done }: {
  state: TicketAnswerState;
  items: { readonly current: readonly ActionItem[] };
  report(id: string, patch: Partial<TicketAnswerState>): void;
  done(id: string, notice: string | null): void;
}) {
  const { item, intent, sent, answer, note } = state;
  const action = useTicketCloseAction({
    ticket: item,
    performUpdate: (id, patch, options) => writeBoardTicket(items.current, id, patch, options, intent),
  });
  const { error, doneBlocked, closeTicket } = action;
  const waits = answer === "not-yet" && action.owner.status === "loading";
  const last = useRef(0);
  useEffect(() => {
    if (sent === last.current || waits) return;
    last.current = sent;
    void closeTicket(answer === "yes" ? "done" : "back", note).then(result => {
      if (result.ok) done(item.id, result.notice?.message ?? null);
      else report(item.id, { busy: false });
    });
  }, [sent, waits, answer, note, closeTicket, done, report, item.id]);
  useEffect(() => { report(item.id, { error, refused: doneBlocked }); }, [report, item.id, error, doneBlocked]);
  return null;
}

/** Yes and Not yet for any number of rows at once. `runs` has to stay mounted for as long as the list is. */
export function useTicketAnswers(items: readonly ActionItem[], onNotice: (text: string | null) => void) {
  const [answers, setAnswers] = useState<ReadonlyMap<string, TicketAnswerState>>(() => new Map());
  const current = useRef(items);
  current.current = items;
  const patch = useCallback((id: string, next: Partial<TicketAnswerState>) => setAnswers(all => {
    const now = all.get(id);
    return now && Object.entries(next).some(([key, value]) => now[key as keyof TicketAnswerState] !== value)
      ? new Map(all).set(id, { ...now, ...next }) : all;
  }), []);
  const drop = useCallback((id: string) => setAnswers(all => {
    if (!all.has(id)) return all;
    const next = new Map(all);
    next.delete(id);
    return next;
  }), []);
  const say = useCallback((answer: TicketAnswerState["answer"], item: ActionItem) => {
    onNotice(null);
    const intent = captureBoardIntent(item.egregoreProjectId || "", item.id);
    setAnswers(all => {
      const now = all.get(item.id);
      if (now?.busy) return all;
      const again = now?.answer === answer ? now : null;
      return new Map(all).set(item.id, {
        answer, item, intent,
        sent: answer === "yes" ? (again?.sent ?? 0) + 1 : 0, note: "", busy: answer === "yes", refused: false, error: null,
      });
    });
  }, [onNotice]);
  const send = useCallback((id: string, note: string) => setAnswers(all => {
    const now = all.get(id);
    return now && !now.busy ? new Map(all).set(id, { ...now, note, sent: now.sent + 1, busy: true }) : all;
  }), []);
  const done = useCallback((id: string, notice: string | null) => { drop(id); if (notice) onNotice(notice); }, [drop, onNotice]);
  const runs = [...answers.values()].map(state =>
    <AnswerRun key={`${state.answer}:${state.item.id}`} state={state} items={current} report={patch} done={done} />);
  const on = useMemo(() => ({ say, send, drop, edit: (id: string, note: string) => patch(id, { note }) }), [say, send, drop, patch]);
  return { answers, on, runs };
}
