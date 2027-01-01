import { createContext, useLayoutEffect, useRef, type MouseEvent, type ReactNode, type RefObject } from "react";
import { ArrowUp, Mic, Square } from "lucide-react";
import { PhoneKey, type PhoneHold } from "@/ui/design/patterns/phone";
import { Swaps } from "@/ui/design/motion/Swaps";
import type { ComposerDraft } from "./ComposerDraft";

/** What a tap on the round key of the message box does now. */
export type PhoneBoxMain = {
  does: "send" | "stop" | "speak";
  label: string;
  title?: string;
  /** Drawn quietly: nothing is there to send yet. */
  quiet?: boolean;
  /** The box holds nothing. */
  empty?: boolean;
  disabled?: boolean;
  /** So many answers go along. */
  replies?: number;
  press(): void;
};

export type PhoneBox = {
  main: PhoneBoxMain;
  /** How full the agent's context is, in percent. */
  full?: number;
  /** Sends what the box holds, as a tap on Send does. */
  submit(): void;
  /** While somebody speaks, the words of the box step back. */
  speaks(active: boolean): void;
  /** The line over the box. */
  cue: HTMLElement | null;
};

/** Who speaks for the round key on the phone. The voice takes it over while it listens. */
export const PhoneBoxContext = createContext<PhoneBox | null>(null);

const SIGNS: Record<PhoneBoxMain["does"], ReactNode> = {
  send: <ArrowUp />,
  stop: <Square fill="currentColor" />,
  speak: <Mic />,
};

export function PhoneBoxKey({ main, full, hold, held }: { main: PhoneBoxMain; full?: number; hold?: PhoneHold; held?: boolean }) {
  /** Which sign the key had when a tap on it began, and what the last tap did. */
  const began = useRef<PhoneBoxMain["does"] | null>(null);
  const last = useRef<PhoneBoxMain["does"] | null>(null);
  const press = (event: MouseEvent) => {
    const from = began.current ?? main.does;
    began.current = null;
    // A tap that began on another sign never stops the turn, nor does the second half of a double tap on
    // Send. One that began on Stop never sends.
    if (from !== main.does && (from === "stop" || main.does === "stop")) return;
    if (main.does === "stop" && event.detail > 1 && last.current === "send") return;
    last.current = main.does;
    main.press();
  };
  return (
    <PhoneKey label={main.label} title={main.title ?? main.label} full={held ? undefined : full} quiet={main.quiet} disabled={main.disabled} hold={hold}
      className="lens-composer-send" data-held={held || undefined}
      aria-description={main.replies ? `${main.replies} pending ${main.replies === 1 ? "reply" : "replies"}` : undefined}
      // The keyboard stays while one taps.
      onMouseDown={(event) => event.preventDefault()} onPointerDownCapture={() => { began.current = main.does; }} onClick={press}>
      <Swaps name={main.does} way={main.does === "speak" ? "fades" : "flies"}>{SIGNS[main.does]}</Swaps>
      {main.replies ? <span className="lens-composer-reply-count" aria-hidden="true">{main.replies}</span> : null}
    </PhoneKey>
  );
}

/** Two lines of text and more take the whole width; plus and key then stand below them. Says it on the row
 * itself, never by a render: this runs while one types. */
export function usePhoneBoxLines(row: HTMLElement | null, field: RefObject<HTMLTextAreaElement>, draft: ComposerDraft | undefined): void {
  useLayoutEffect(() => {
    const text = field.current;
    if (!row || !text || typeof ResizeObserver === "undefined") return;
    // In the narrow line it broke at so many letters. Below them it fits into one line again.
    let brokeAt = 0;
    const look = () => {
      const { value } = text;
      if (brokeAt) {
        if (value.length >= brokeAt || value.includes("\n")) return;
        brokeAt = 0;
        row.removeAttribute("data-lines");
      } else if (value && text.scrollHeight > parseFloat(getComputedStyle(text).lineHeight) * 2) {
        brokeAt = value.length;
        row.setAttribute("data-lines", "");
      }
    };
    const observer = new ResizeObserver(look);
    observer.observe(text);
    text.addEventListener("input", look);
    // A sent text leaves without a key pressed.
    const stop = draft?.subscribe(() => { if (brokeAt) requestAnimationFrame(look); });
    look();
    return () => {
      observer.disconnect();
      text.removeEventListener("input", look);
      stop?.();
      row.removeAttribute("data-lines");
    };
  }, [row, field, draft]);
}
