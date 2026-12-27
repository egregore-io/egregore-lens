import { useContext, useLayoutEffect, useSyncExternalStore } from "react";
import { SurfaceFrameContext } from "./surfaceHeader";

/**
 * What a pane shows, in the words of somebody who points at it. An agent that
 * is written to from there is told; the page itself draws nothing of it.
 */
export type ShownHere = Readonly<{
  /** "this ticket", "this change". */
  words: string;
  /** Which one: its name and where to find it. One line. */
  text: string;
  /** The agent it is about, by id or name: the first to write to. */
  agent?: string | null;
}>;

const published = new Map<string, { decl: ShownHere }[]>();
const listeners = new Set<() => void>();
const tell = () => { for (const listener of [...listeners]) listener(); };
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function publishShownHere(key: string, decl: ShownHere): () => void {
  const entry = { decl };
  published.set(key, [...published.get(key) ?? [], entry]);
  tell();
  return () => {
    const rest = (published.get(key) ?? []).filter((other) => other !== entry);
    if (rest.length) published.set(key, rest);
    else published.delete(key);
    tell();
  };
}

/** Said by whatever is drawn in a pane. The one said last, the most exact, counts. */
export function useShownHere(decl: ShownHere | null): void {
  const key = useContext(SurfaceFrameContext)?.key;
  const { words, text, agent } = decl ?? {};
  useLayoutEffect(() => {
    if (key && words && text) return publishShownHere(key, { words, text, agent });
  }, [agent, key, text, words]);
}

export function useWhatIsShown(key: string | null | undefined): ShownHere | null {
  const read = () => (key ? published.get(key)?.at(-1)?.decl : null) ?? null;
  return useSyncExternalStore(subscribe, read, read);
}
