import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { useLensRuntimeOptional } from "@/runtime";
import { unsentShelf } from "@/lib/unsentText";
import { draftEditorFor, isDraftDirty, reconcileDraftEditor, type DraftEditor } from "./actionBoardDraft";
import type { ActionItem } from "./actionBoardModel";
import type { ActionItemManualUpdateKind } from "@/runtime/types/projects";

type DraftSession = {
  nextRevision(): number;
  read(): DraftEditor;
  subscribe(listener: () => void): () => void;
  update(change: (value: DraftEditor) => DraftEditor): void;
};
type TaskDrafts = Map<string, DraftSession>;

// One draft per ticket and Lens runtime: every open view of a ticket (its window,
// its tab, a card on a board) edits the same text, and unsaved or in-flight work
// stays when the last of them closes.
const retained = new WeakMap<object, TaskDrafts>();
const NO_RUNTIME = {};

function taskDrafts(runtime: object): TaskDrafts {
  let tasks = retained.get(runtime);
  if (!tasks) retained.set(runtime, tasks = new Map());
  return tasks;
}

function createDraftSession(tasks: TaskDrafts, id: string | null, item: ActionItem | null) {
  let current = draftEditorFor(item);
  let revision = 0;
  const listeners = new Set<() => void>();
  const settle = () => {
    if (!id) return;
    if (listeners.size || isDraftDirty(current) || current.saves.length) tasks.set(id, session);
    else if (tasks.get(id) === session) tasks.delete(id);
  };
  const session: DraftSession = {
    nextRevision: () => ++revision,
    read: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      settle();
      return () => {
        listeners.delete(listener);
        settle();
      };
    },
    update(change: (value: DraftEditor) => DraftEditor) {
      const next = change(current);
      if (next === current) return;
      current = next;
      settle();
      for (const listener of listeners) listener();
    },
  };
  // Known from the start, so views that open together share it.
  if (id) tasks.set(id, session);
  return session;
}

export function useActionBoardDraft(item: ActionItem | null) {
  const runtime = useLensRuntimeOptional();
  const id = item?.id ?? null;
  const session = useMemo(() => {
    const tasks = taskDrafts(runtime ?? NO_RUNTIME);
    return (id && tasks.get(id)) || createDraftSession(tasks, id, item);
    // Only the first picture is drawn from the item here; later ones are taken in below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtime, id]);
  const editor = useSyncExternalStore(session.subscribe, session.read, session.read);
  useLayoutEffect(() => {
    session.update((current) => reconcileDraftEditor(current, item));
  }, [session, item]);
  return { editor, session };
}

export type UpdateText = Readonly<{ kind: ActionItemManualUpdateKind; body: string; findings: string }>;
const NO_UPDATE_TEXT: UpdateText = { kind: "note", body: "", findings: "" };
type UpdateTexts = { byTicket: Map<string, UpdateText>; listeners: Set<() => void> };
const updateTexts = new WeakMap<object, UpdateTexts>();
/** Also after a restart. An update is only posted by the person who writes it. */
const writtenUpdates = unsentShelf<UpdateText>("update:");

/** An update being written on a ticket: kept like the draft above, until it is posted or cleared. */
export function useUpdateText(id: string) {
  const runtime = useLensRuntimeOptional() ?? NO_RUNTIME;
  let texts = updateTexts.get(runtime);
  if (!texts) updateTexts.set(runtime, texts = { byTicket: new Map(), listeners: new Set() });
  const { byTicket, listeners } = texts;
  const subscribe = useCallback((listener: () => void) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, [listeners]);
  const read = () => byTicket.get(id) ?? NO_UPDATE_TEXT;
  const text = useSyncExternalStore(subscribe, read, read);
  useEffect(() => writtenUpdates.restore(id, (left) => {
    const now = byTicket.get(id);
    const next = now?.body && now.body !== left.body ? { ...now, body: `${now.body} ${left.body}` } : left;
    byTicket.set(id, next);
    writtenUpdates.keep(id, next);
    for (const listener of listeners) listener();
  }), [byTicket, id, listeners]);
  const change = (patch: Partial<UpdateText>) => {
    const next = { ...read(), ...patch };
    if (next.body || next.findings || next.kind !== NO_UPDATE_TEXT.kind) byTicket.set(id, next);
    else byTicket.delete(id);
    writtenUpdates.keep(id, next.body || next.findings ? next : null);
    for (const listener of listeners) listener();
  };
  /** Posted: cleared, unless something else was typed since. */
  const posted = (sent: UpdateText) => { if (read() === sent) change(NO_UPDATE_TEXT); };
  return { text, change, posted };
}
