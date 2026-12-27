import { useCallback, useSyncExternalStore } from "react";
import { savedHookDocument, type NexusSessionStreamStore, type NexusStreamRow } from "./sessionStreamStore";

export type PreviewFrame = { id: string; offset: number; delta: string }
  | { id: string; messageId: string } | null;
type Preview = { id: string; text: string };
type Display = {
  listeners: Set<() => void>;
  preview: Preview | null;
  /** The chat already draws these words as a row. */
  drawn?: boolean;
  messageId?: string;
  length: number;
  timer?: ReturnType<typeof setTimeout>;
  unsubscribe?: () => void;
};

function answer(row: NexusStreamRow | undefined) {
  if (!row) return;
  if (row.evidence) {
    const doc = savedHookDocument(row);
    if (doc?.kind === "text" && typeof doc.data.text === "string") {
      return { id: doc.data.itemId, text: doc.data.text };
    }
  } else if (row.role === "agent" && !row.tool && !row.channel) {
    return { id: row.messageId ?? row.id, text: row.text };
  }
}

/** Whether one of the last answers begins with these words. A new answer that begins like
 * an old one is shown as soon as it goes on in another way. */
function isDrawn(text: string, rows: ReadonlyMap<string, NexusStreamRow>) {
  const all = [...rows.values()];
  for (let index = all.length - 1, seen = 0; index >= 0 && seen < LAST_ANSWERS; index -= 1) {
    const drawn = answer(all[index])?.text;
    if (!drawn) continue;
    if (drawn.trimStart().startsWith(text.trim())) return true;
    seen += 1;
  }
  return false;
}
const LAST_ANSWERS = 3;

// Mounted tails only. Neither a stream row nor a recovery source.
export class LiveTextPreviews {
  private displays = new Map<string, Display>();

  subscribe(key: string, notify: () => void) {
    const display: Display = this.displays.get(key) ?? {
      listeners: new Set(), preview: null, length: 0,
    };
    this.displays.set(key, display);
    display.listeners.add(notify);
    return () => {
      display.listeners.delete(notify);
      if (!display.listeners.size) {
        this.clear(display);
        this.displays.delete(key);
      }
    };
  }

  get(key: string) {
    const display = this.displays.get(key);
    return display && !display.drawn ? display.preview : null;
  }

  reset() {
    for (const display of this.displays.values()) this.clear(display);
  }

  private clear(display: Display) {
    clearTimeout(display.timer);
    display.unsubscribe?.();
    display.unsubscribe = undefined;
    display.messageId = undefined;
    display.length = 0;
    display.drawn = false;
    if (!display.preview) return;
    display.preview = null;
    display.listeners.forEach(notify => notify());
  }

  /** The row can be there before the words that grow: the two come by different ways. */
  private compare(key: string, display: Display, stream: NexusSessionStreamStore) {
    const drawn = display.preview !== null && isDrawn(display.preview.text, stream.getSnapshot(key).rows);
    if (drawn === Boolean(display.drawn)) return;
    display.drawn = drawn;
    display.listeners.forEach(notify => notify());
  }

  receive(key: string, frame: PreviewFrame, stream: NexusSessionStreamStore) {
    const display = this.displays.get(key);
    if (!display) return;
    if (!frame) return this.clear(display);
    if ("messageId" in frame) {
      if (display.preview?.id === frame.id) display.messageId = frame.messageId;
      return;
    }
    if (display.preview?.id !== frame.id) {
      this.clear(display);
      if (frame.offset !== 0) return;
      const before = stream.getSnapshot(key);
      if (before.hasAfter) return;
      let tail: string | undefined;
      for (const id of before.rows.keys()) tail = id;
      // Watch accepted rows, including a history refresh that beats the live push.
      // START without content must leave the preview in place.
      display.unsubscribe = stream.subscribeLane(key, () => {
        const current = stream.getSnapshot(key);
        if (current.hasAfter || current.turnEndRevision !== before.turnEndRevision) {
          return this.clear(display);
        }
        if (current.rows === before.rows) return;
        // A prepend while reading older history is not a new answer.
        let atTail = !tail || !current.rows.has(tail);
        for (const [id, row] of current.rows) {
          if (id === tail) atTail = true;
          const previous = before.rows.get(id);
          if (previous === row) continue;
          const next = answer(row);
          if (!next?.text || next.text === answer(previous)?.text) continue;
          if (display.messageId ? display.messageId === next.id : atTail) return this.clear(display);
        }
        this.compare(key, display, stream);
      });
    }
    if (display.length !== frame.offset) return this.clear(display);
    for (const _point of frame.delta) display.length++;
    display.preview = { id: frame.id, text: (display.preview?.text ?? "") + frame.delta };
    display.drawn = isDrawn(display.preview.text, stream.getSnapshot(key).rows);
    clearTimeout(display.timer);
    display.timer = setTimeout(() => this.clear(display), 8000);
    display.listeners.forEach(notify => notify());
  }
}

export function useLiveTextPreview(ui: { liveTextPreviews?: LiveTextPreviews }, key: string | null) {
  const previews = ui.liveTextPreviews;
  const subscribe = useCallback((notify: () => void) =>
    key && previews ? previews.subscribe(key, notify) : () => {}, [key, previews]);
  const read = useCallback(() => key && previews ? previews.get(key) : null, [key, previews]);
  return useSyncExternalStore(subscribe, read, read);
}
