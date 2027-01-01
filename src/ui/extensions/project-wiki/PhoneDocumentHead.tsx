import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { BookOpen, BookOpenCheck, Check, CodeXml, Ellipsis, ExternalLink, ListTree, MessageSquare, PencilLine, Puzzle } from "lucide-react";
import { PhoneSegments, PhoneSign } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { PhoneArt } from "@/ui/design/DecoDrawing";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { usePhonePageName } from "@/ui/workbench/frame/PhonePage";
import { sectionArtId } from "./NerveDecoArt";

type DocumentEntry = { id: string; title: string; label?: string; depth: number };

/** The head of a page on the phone: what it is, its name, its contents, and all that can be done with it in one card. */
export function PhoneDocumentHead<T extends DocumentEntry>({ title, about, section, contents, mode, onMode, read, edit, review, inspect, onSource, onOpenTab, facts }: {
  title: string; about: string; section: string;
  contents?: { entries: readonly T[]; at?: string; go(entry: T): void };
  /** One chapter at a time, or all of it. Absent: it has no chapters. */
  mode?: "chapters" | "all"; onMode(mode: "chapters" | "all"): void;
  read?: { done: boolean; busy: boolean; toggle(): void };
  edit?: { active: boolean; toggle(): void };
  review?: { open: number; show(): void };
  inspect: { active: boolean; count: number; toggle(): void };
  onSource(): void; onOpenTab?(): void;
  /** Whose it is, its history, its links. */
  facts: ReactNode;
}) {
  const [card, setCard] = useState<{ shows: "contents" | "more"; from: Element } | null>(null);
  const close = () => setCard(null);
  usePhonePreview(card !== null, close);
  usePhonePageName(title);
  const then = (run: () => void) => () => { close(); run(); };
  return <>
    <PhoneTitle over={about} title={title} art={<PhoneArt name={sectionArtId(section)} />} signs={<>
      {contents && <PhoneSign bare label="Contents" aria-haspopup="dialog" onClick={event => setCard({ shows: "contents", from: event.currentTarget })}><ListTree aria-hidden="true" /></PhoneSign>}
      <PhoneSign bare label="Page options" aria-haspopup="dialog" onClick={event => setCard({ shows: "more", from: event.currentTarget })}><Ellipsis aria-hidden="true" /></PhoneSign>
    </>} />
    {card?.shows === "contents" && contents && <PhoneSheet label="Contents" from={card.from} onClose={close}>
      {contents.entries.map(entry => <button key={entry.id} type="button" className="lens-phone-sheet-action" aria-current={entry.id === contents.at ? "location" : undefined}
        style={{ paddingInlineStart: Math.min(4, Math.max(0, entry.depth - 1)) * 14 }} onClick={then(() => contents.go(entry))}>{entry.label || entry.title}</button>)}
    </PhoneSheet>}
    {card?.shows === "more" && <PhoneSheet label={title} quiet from={card.from} onClose={close}>
      {mode && <PhoneSegments label="Reading" value={mode} onChange={onMode} choices={[{ id: "chapters", label: "By chapter" }, { id: "all", label: "All of it" }]} />}
      {read && <button type="button" className="lens-phone-sheet-action" disabled={read.busy} onClick={read.toggle}>{read.done ? <Check aria-hidden="true" size={20} /> : <BookOpenCheck aria-hidden="true" size={20} />} {read.done ? "You have read it" : "Mark as read"}</button>}
      {edit && <button type="button" className="lens-phone-sheet-action" onClick={then(edit.toggle)}>{edit.active ? <BookOpen aria-hidden="true" size={20} /> : <PencilLine aria-hidden="true" size={20} />} {edit.active ? "Read" : "Edit"}</button>}
      {review && <button type="button" className="lens-phone-sheet-action" onClick={then(review.show)}><MessageSquare aria-hidden="true" size={20} /> Review {review.open > 0 && <em>{review.open}</em>}</button>}
      <button type="button" className="lens-phone-sheet-action" onClick={then(onSource)}><CodeXml aria-hidden="true" size={20} /> The text as written</button>
      {(inspect.active || inspect.count > 0) && <button type="button" className="lens-phone-sheet-action" aria-pressed={inspect.active} onClick={then(inspect.toggle)}><Puzzle aria-hidden="true" size={20} /> Its components <em>{inspect.count}</em></button>}
      {onOpenTab && <button type="button" className="lens-phone-sheet-action" onClick={then(onOpenTab)}><ExternalLink aria-hidden="true" size={20} /> Open by itself</button>}
      <div className="phone-page-facts">{facts}</div>
    </PhoneSheet>}
  </>;
}

/** Starts a comment at what one reads now: the first part of the page that is in sight. */
export function PhonePageComment({ within }: { within(): HTMLElement | null }) {
  const start = () => {
    const top = (document.querySelector(".lens-phone-head")?.getBoundingClientRect().bottom ?? 0) + 8;
    const keys = [...within()?.querySelectorAll<HTMLButtonElement>("button.lens-page-block-comment") ?? []];
    const key = keys.find(one => (one.closest("[data-page-block]") ?? one).getBoundingClientRect().bottom > top) ?? keys[0];
    key?.scrollIntoView({ block: "center" });
    key?.click();
  };
  // It floats over the page, so it is drawn beside what scrolls.
  const [seat, setSeat] = useState<Element | null>(null);
  return <>
    <span hidden ref={node => setSeat(node?.closest(".phone-project, .lens-surface-frame") ?? null)} />
    {seat && createPortal(<button type="button" className="lens-phone-say" onClick={start}>Comment on this page<MessageSquare aria-hidden="true" size={18} /></button>, seat)}
  </>;
}
