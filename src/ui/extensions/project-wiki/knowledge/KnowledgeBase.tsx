import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowLeft, Search } from "lucide-react";
import { ClothBackdrop } from "@/ui/design/patterns/layout/ClothBackdrop";
import { NerveDecoArt } from "../NerveDecoArt";
import { knowledgePlace, knowledgeSection, pageOfChapter, type Chapter, type Guide } from "./guides";
import { LensWindow } from "./LensWindow";
import { NerveHalves } from "./NerveHalves";
import { ProductMark } from "./marks";
import { STARTING_LOOK } from "./tokenFacts";
import { themePages, type GuidePage } from "./themePages";
import "./knowledge.css";

const THEMES = "themes";
/** After a turn of the wheel the next one counts only once the wheel has been quiet this long: a touchpad runs on by itself. */
const WHEEL_QUIET_MS = 160;
const calmly = (): ScrollBehavior => window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

/** `brief`: only the first two that are written, without their notes. */
function Questions({ chapter, onPage, brief }: { chapter: Chapter; onPage(id: string): void; brief?: boolean }) {
  const shown = brief ? chapter.questions.filter(question => question.page).slice(0, 2) : chapter.questions;
  return <div className="kb-questions">{shown.map(({ label, note, page }) => page
    ? <button key={label} type="button" onClick={() => onPage(page)}><b>{label}</b>{note && !brief && <small>{note}</small>}</button>
    : <span key={label} title="Not written yet">{label}</span>)}</div>;
}

/** All guides, held like a hand of cards. */
function Hand({ guides, card, onCard, onGuide, onPage }: { guides: readonly Guide[]; card: number; onCard(at: number): void; onGuide(guide: Guide): void; onPage(guide: Guide, chapter: Chapter, page: string): void }) {
  const guide = guides[card];
  const middle = (guides.length - 1) / 2;
  const first = guide.chapters.find(pageOfChapter);
  return (
    <div className="kb-hand" onKeyDown={event => {
      const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
      if (step) onCard((card + step + guides.length) % guides.length);
    }}>
      <header>
        <h2>{guide.mark ? <ProductMark of={guide.mark} kind="word" label={guide.name} /> : guide.name}</h2>
        <div><p>{guide.say}</p><button type="button" className="kb-strong" onClick={() => onGuide(guide)}>Open the guide</button>
          {first && <Questions chapter={first} brief onPage={page => onPage(guide, first, page)} />}</div>
      </header>
      <div className="kb-cards" style={{ "--lean": `${(card - middle) * 5.6}%` } as CSSProperties}>
        {guides.map((entry, at) => {
          const off = at - card;
          return <button key={entry.id} type="button" className="kb-card" aria-pressed={at === card} data-side={off > 0 ? "right" : undefined}
            style={{ "--turn": `${off * 8 + Math.sign(off) * 3.4}deg`, zIndex: 20 - Math.abs(off) } as CSSProperties}
            onClick={() => (at === card ? onGuide(entry) : onCard(at))}>
            <NerveDecoArt section={entry.art} className="kb-card-art" />
            {entry.mark && <span className="kb-card-mark"><ProductMark of={entry.mark} kind="mark" /></span>}
            <b>{entry.name}</b>
          </button>;
        })}
      </div>
    </div>
  );
}

/** The chapters of one guide, one below the other. For Lens its own window stands behind them. */
function Chapters({ guide, at, onAt, onPage }: { guide: Guide; at: number; onAt(at: number): void; onPage(chapter: Chapter, page: string): void }) {
  const scroller = useRef<HTMLDivElement>(null);
  const goal = useRef<number | null>(null);
  // Where one is, is told by the address. What this view has said itself needs no second move.
  const told = useRef<number | null>(null);
  useLayoutEffect(() => {
    const box = scroller.current;
    if (!box || told.current === at) return;
    if (told.current === null) box.scrollTop = at * box.clientHeight;
    else { goal.current = at; box.scrollTo({ top: at * box.clientHeight, behavior: calmly() }); }
    told.current = at;
  }, [at]);
  const goTo = useCallback((next: number) => {
    const box = scroller.current;
    told.current = next;
    onAt(next);
    if (!box || Math.abs(box.scrollTop - next * box.clientHeight) < 1) return;
    goal.current = next;
    box.scrollTo({ top: next * box.clientHeight, behavior: calmly() });
  }, [onAt]);
  // One turn of the wheel is one chapter. Left to itself a chapter would snap back after each small step.
  const turn = useRef<(step: number) => void>(() => {});
  turn.current = step => {
    const next = Math.max(0, Math.min(guide.chapters.length - 1, at + step));
    if (next !== at) goTo(next);
  };
  useEffect(() => {
    const box = scroller.current;
    if (!box) return;
    let last = 0;
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      const quiet = event.timeStamp - last > WHEEL_QUIET_MS;
      last = event.timeStamp;
      if (quiet && goal.current === null) turn.current(Math.sign(event.deltaY));
    };
    box.addEventListener("wheel", wheel, { passive: false });
    return () => box.removeEventListener("wheel", wheel);
  }, []);
  const chapter = guide.chapters[at];
  const page = pageOfChapter(chapter);
  return (
    <div className="kb-chapters" ref={scroller} tabIndex={-1} onTouchStart={() => { goal.current = null; }}
      onScroll={({ currentTarget: box }) => {
        const seen = box.scrollTop / Math.max(1, box.clientHeight);
        if (goal.current !== null) { if (Math.abs(seen - goal.current) < .02) goal.current = null; return; }
        const next = Math.max(0, Math.min(guide.chapters.length - 1, Math.round(seen)));
        if (next !== at) { told.current = next; onAt(next); }
      }}>
      <div className="kb-behind">{guide.id === "lens"
        ? <LensWindow chapters={guide.chapters} at={at} opens={page !== null} onOpen={() => { if (page) onPage(chapter, page); }} onChapter={goTo} />
        : <nav className="kb-names" aria-label="Chapters">{guide.chapters.map((entry, index) => (
          <button key={entry.id} type="button" aria-current={index === at || undefined} onClick={() => goTo(index)}>{entry.name}</button>))}</nav>}</div>
      <div className="kb-texts">{guide.chapters.map(entry => (
        <section key={entry.id}><div><h2>{entry.name}</h2><p>{entry.say}</p><Questions chapter={entry} onPage={id => onPage(entry, id)} /></div></section>
      ))}</div>
    </div>
  );
}

function Page({ pages, page, onPage }: { pages: readonly GuidePage[]; page: GuidePage; onPage(id: string): void }) {
  const scroller = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const [part, setPart] = useState(0);
  const at = pages.indexOf(page);
  useEffect(() => { scroller.current?.scrollTo({ top: 0 }); setPart(0); title.current?.focus({ preventScroll: true }); }, [page.id]);
  const headings = () => [...scroller.current?.querySelectorAll<HTMLElement>("article h3") ?? []];
  const beside = (index: number, word: string): ReactNode => pages[index]
    ? <button type="button" onClick={() => onPage(pages[index].id)}><small>{word}</small>{pages[index].name}</button> : <span />;
  return (
    <div className="kb-page" ref={scroller} data-wide={page.wide || undefined} onScroll={({ currentTarget: box }) => {
      const line = box.getBoundingClientRect().top + 140, ended = box.scrollTop + box.clientHeight > box.scrollHeight - 8;
      const next = ended ? page.parts.length - 1 : Math.max(0, headings().findLastIndex(heading => heading.getBoundingClientRect().top <= line));
      if (next !== part) setPart(next);
    }}>
      <nav aria-label="Pages of this chapter">{pages.map(entry => (
        <button key={entry.id} type="button" aria-current={entry === page ? "page" : undefined} onClick={() => onPage(entry.id)}>{entry.name}</button>))}</nav>
      <article>
        <h2 ref={title} tabIndex={-1}>{page.name}</h2>
        <p className="kb-lead">{page.lead}</p>
        {page.parts.map(entry => <section key={`${page.id}/${entry.id}`}>{entry.title && <h3>{entry.title}</h3>}{entry.body}</section>)}
        <footer>{beside(at - 1, "Before")}{beside(at + 1, "Next")}</footer>
      </article>
      {!page.wide && <nav className="kb-contents" aria-label="On this page"><b>On this page</b>{page.parts.map((entry, index) => (
        <button key={entry.id} type="button" aria-current={index === part || undefined} onClick={() => {
          const box = scroller.current, heading = headings()[index];
          if (box && heading) box.scrollTo({ top: box.scrollTop + heading.getBoundingClientRect().top - box.getBoundingClientRect().top - 26, behavior: calmly() });
        }}>{entry.title}</button>))}</nav>}
    </div>
  );
}

function Finder({ guides, onFound }: { guides: readonly Guide[]; onFound(guide: Guide, chapter: Chapter, page?: string): void }) {
  const [text, setText] = useState("");
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const found = words.length ? guides.flatMap(guide => guide.chapters.flatMap(chapter => chapter.questions.map(question => ({ guide, chapter, question }))))
    .filter(({ guide, chapter, question }) => words.every(word => `${guide.name} ${chapter.name} ${question.label} ${question.note ?? ""}`.toLowerCase().includes(word)))
    .sort((a, b) => Number(Boolean(b.question.page)) - Number(Boolean(a.question.page))).slice(0, 7) : [];
  return (
    <div className="kb-finder" onKeyDown={event => { if (event.key === "Escape") setText(""); }}>
      <label><Search aria-hidden="true" size={16} /><input type="search" aria-label="Search the guides" placeholder="How can we help?" value={text} onChange={event => setText(event.target.value)} /></label>
      {words.length > 0 && <div>{found.map(({ guide, chapter, question }) => (
        <button key={`${guide.id}/${chapter.id}/${question.label}`} type="button" onClick={() => { setText(""); onFound(guide, chapter, question.page); }}>
          {question.label}<small>{guide.name}, {chapter.name}{question.page ? "" : ", not written yet"}</small></button>))}
        {!found.length && <p>Nothing found.</p>}</div>}
    </div>
  );
}

/** The guides of one project, as one half of its Nerve Center. `place` is its address there. With one guide there is no hand to choose from. */
export function KnowledgeBase({ guides, place, onPlace, onRecords }: { guides: readonly Guide[]; place: string; onPlace(place: string): void; onRecords(): void }) {
  const { guide: named, chapter: at, page: pageId } = knowledgePlace(place, guides);
  const alone = guides.length === 1;
  const guide = named ?? (alone ? guides[0] : null);
  const [card, setCard] = useState(() => Math.max(0, guides.findIndex(entry => entry === guide)));
  useEffect(() => { if (guide) setCard(Math.max(0, guides.indexOf(guide))); }, [guide, guides]);
  const openPage = useCallback((book: Guide, chapter: Chapter, page: string) => onPlace(knowledgeSection(book.id, chapter.id, page)), [onPlace]);
  const here = guide?.chapters[at] ?? null;
  // Only the guide of Lens has pages so far. An address that names one elsewhere opens the chapter.
  const pages = useMemo(() => (guide?.id === "lens" && here ? themePages(id => openPage(guide, here, id)) : []), [guide, here, openPage]);
  const page = pageId ? pages.find(entry => entry.id === pageId) ?? null : null;
  const themed = guide?.id === "lens" && (page !== null || here?.id === THEMES);
  return (
    <div className="kb" data-view={page ? "page" : guide ? "chapters" : "hand"} data-themed={themed || undefined}>
      <style>{STARTING_LOOK}</style>
      <header className="kb-head">
        <h1 className="lens-project-wiki-title">Nerve Center</h1>
        <NerveHalves value="knowledge" onChange={half => { if (half === "records") onRecords(); }} />
        <Finder guides={guides} onFound={(book, found, id) => onPlace(knowledgeSection(book.id, found.id, id))} />
      </header>
      <div className="kb-stage">
        {guide && <div className="kb-cloth" aria-hidden="true"><ClothBackdrop calm tinted={themed} fold={`${guide.id} ${here?.id}`} /></div>}
        {guide && <div className="kb-crumbs">
          {(page || !alone) && <button type="button" onClick={() => onPlace(page && here ? knowledgeSection(guide.id, here.id) : knowledgeSection())}><ArrowLeft aria-hidden="true" size={16} />{page && here ? `${guide.name}, ${here.name}` : "All guides"}</button>}
          {!page && <span>{guide.mark && <ProductMark of={guide.mark} kind="small" />}{guide.name}</span>}
        </div>}
        {page ? <Page pages={pages} page={page} onPage={id => { if (guide && here) openPage(guide, here, id); }} />
          : guide ? <Chapters key={guide.id} guide={guide} at={at} onAt={next => onPlace(knowledgeSection(guide.id, guide.chapters[next].id))} onPage={(entry, id) => openPage(guide, entry, id)} />
          : <Hand guides={guides} card={Math.min(card, guides.length - 1)} onCard={setCard} onGuide={entry => onPlace(knowledgeSection(entry.id))} onPage={openPage} />}
      </div>
    </div>
  );
}
