import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

/** A question that stands open in the chat lends itself the message box: what is written there answers it. */
export type OwnWords = {
  /** Something is chosen or written already and could go. */
  ready: boolean;
  sending: boolean;
  /** What the round key does then. */
  label: string;
  /** False when it did not go; the words then stay in the box. */
  answer(text: string): Promise<boolean>;
  send(): void;
};

const Offer = createContext<((id: string, words: OwnWords | null) => void) | null>(null);
const Offered = createContext<OwnWords | null>(null);

export function OwnWordsProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState<readonly (readonly [string, OwnWords])[]>([]);
  const offer = useCallback((id: string, words: OwnWords | null) => setOpen((now) => {
    const others = now.filter(([other]) => other !== id);
    return words ? [...others, [id, words] as const] : others;
  }), []);
  return <Offer.Provider value={offer}><Offered.Provider value={open.at(-1)?.[1] ?? null}>{children}</Offered.Provider></Offer.Provider>;
}

/** What the message box answers, if a question is open in this chat. */
export const useOwnWords = () => useContext(Offered);

/** Offers it as long as the question is drawn. Returns whether there is a message box to take it. */
export function useOfferOwnWords(id: string, words: OwnWords | null): boolean {
  const offer = useContext(Offer);
  const latest = useRef(words);
  latest.current = words;
  const steady = useMemo(() => ({
    answer: (text: string) => latest.current?.answer(text) ?? Promise.resolve(false),
    send: () => latest.current?.send(),
  }), []);
  const [ready, sending, label] = [words?.ready ?? false, words?.sending ?? false, words?.label];
  useLayoutEffect(() => {
    if (!offer || label === undefined) return;
    offer(id, { ready, sending, label, ...steady });
    return () => offer(id, null);
  }, [offer, id, ready, sending, label, steady]);
  return offer !== null && words !== null;
}
