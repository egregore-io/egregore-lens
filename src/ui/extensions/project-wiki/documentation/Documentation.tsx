import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BookOpen, ChevronDown, Search, X } from "lucide-react";
import { Input } from "@/ui/design/primitives/controls/Input";
import { NerveHalves } from "../knowledge/NerveHalves";
import { ProductMark } from "../knowledge/marks";
import { ColoursChoice, useKnowledgeColours } from "../knowledge/ColoursChoice";
import { lookOf, lookSheet } from "../knowledge/look";
import { colouredCode } from "../knowledge/colouredCode";
import { Blocks, Drawing, type Goes } from "./Blocks";
import { isWritten, pageAsText, pagesOf, type Content, type DocumentationPage, type Listed, type SourceFile } from "./content";
import { SHELF, SHELF_DRAWING, contentOf, neighbours, readingPlace, search, sectionOf, sectionOfPage, sourceFiles, type ReadingPlace } from "./shelf";
import "../knowledge/knowledge.css";
import "../knowledge/drawing.css";
import "./documentation.css";

const NexusTakenApart = lazy(() => import("./films/NexusTakenApart").then(({ NexusTakenApart: one }) => ({ default: one })));
const calmly = (): ScrollBehavior => window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";

function Mark({ of }: { of: Listed }) {
  return of === SHELF[0] ? <ProductMark of="nexus" kind="small" /> : <span className="docs-letter" aria-hidden="true">{of.name.slice(0, 1)}</span>;
}
function Row({ of, onOpen, current }: { of: Listed; onOpen(id: string): void; current?: boolean }) {
  const words = <><Mark of={of} /><span><b>{of.name}</b><small>{of.says}</small></span></>;
  return isWritten(of) ? <button type="button" className="docs-row" aria-current={current || undefined} onClick={() => onOpen(of.id)}>{words}</button>
    : <div className="docs-row" data-empty="">{words}<small>Not written yet</small></div>;
}

/** Which documentation is open, and the way to the others. */
function Switcher({ open, onOpen, onShelf }: { open: Listed; onOpen(id: string): void; onShelf(): void }) {
  const [unfolded, setUnfolded] = useState(false), box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!unfolded) return;
    const away = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) setUnfolded(false); };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [unfolded]);
  const take = (go: () => void) => { setUnfolded(false); go(); };
  return (
    <div className="docs-switcher" ref={box} onKeyDown={event => { if (event.key === "Escape" && unfolded) { event.stopPropagation(); setUnfolded(false); } }}>
      <button type="button" aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}><Mark of={open} /><b>{open.name}</b><ChevronDown size={16} aria-hidden="true" /></button>
      {unfolded && <div>{SHELF.filter(isWritten).map(one => <Row key={one.id} of={one} current={one === open} onOpen={id => take(() => onOpen(id))} />)}
        <button type="button" className="docs-all" onClick={() => take(onShelf)}>How they fit together</button></div>}
    </div>
  );
}

function Contents({ place, part, page, onPlace, onPart }: { place: Exclude<ReadingPlace, { on: "shelf" }>; part: number; page: DocumentationPage | null; onPlace(place: string): void; onPart(at: number): void }) {
  const [text, setText] = useState(""), [unfolded, setUnfolded] = useState(false), found = useMemo(() => search(text, place.of), [text, place.of]);
  const list = useRef<HTMLDivElement>(null), here = place.on === "page" ? place.page : null;
  useEffect(() => { list.current?.querySelector("[aria-current=page]")?.scrollIntoView?.({ block: "nearest" }); }, [here]);
  const go = (id: string) => { setText(""); onPlace(sectionOfPage(id)); };
  // Only a narrow window folds the list; what was chosen there closes it.
  useEffect(() => setUnfolded(false), [place]);
  return (
    <nav className="docs-contents" data-unfolded={unfolded || undefined} aria-label={`Pages of ${place.of.name}`}>
      <Switcher open={place.of} onOpen={id => onPlace(sectionOf(id))} onShelf={() => onPlace(sectionOf(null))} />
      <button type="button" className="docs-unfold" aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>Pages</button>
      <label className="docs-search"><Search size={15} aria-hidden="true" /><Input bare type="search" value={text} placeholder="Search" aria-label="Search the documentation" onChange={event => setText(event.target.value)}
        onKeyDown={event => { if (event.key === "Enter" && found[0]) go(found[0].page); }} /></label>
      <div className="docs-list" ref={list}>
        {text.trim() ? <>{found.map(one => <button key={one.page} type="button" onClick={() => go(one.page)}>{one.question}<small>{one.of === place.of ? one.name : `${one.of.name}, ${one.name}`}</small></button>)}
          {!found.length && <p>Nothing found.</p>}</>
          : <>
            {place.of === SHELF[0] && <button type="button" aria-current={place.on === "beginning" ? "page" : undefined} onClick={() => onPlace(sectionOf(place.of.id))}>Overview</button>}
            {place.of.groups.map((group, at) => <div key={at}>{group.name && <h4>{group.name}</h4>}{group.pages.map(entry => entry.id
              ? <div key={entry.name}><button type="button" aria-current={entry.id === here ? "page" : undefined} onClick={() => go(entry.id!)}>{entry.name}</button>
                {entry.id === here && page?.id === here && <div className="docs-parts">{page.parts.map((one, index) => <button key={one.id} type="button" aria-current={index === part || undefined} onClick={() => { setUnfolded(false); onPart(index); }}>{one.title}</button>)}</div>}</div>
              : <p key={entry.name}>{entry.name}</p>)}</div>)}
            {place.of === SHELF[0] && <div><h4>Documentation of their own</h4>{SHELF.slice(1).filter(isWritten).map(one => <button key={one.id} type="button" onClick={() => onPlace(sectionOf(one.id))}>{one.name}</button>)}</div>}
          </>}
      </div>
    </nav>
  );
}

/** A piece of the source beside the text, with the lines that are meant. */
function Source({ file, onClose }: { file: string; onClose(): void }) {
  const [piece, setPiece] = useState<SourceFile | null | undefined>(undefined), lines = useRef<HTMLDivElement>(null), close = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let on = true;
    setPiece(undefined);
    sourceFiles().then(all => { if (on) setPiece(all[file] ?? null); }, () => { if (on) setPiece(null); });
    close.current?.focus({ preventScroll: true });
    return () => { on = false; };
  }, [file]);
  useEffect(() => { const box = lines.current, meant = box?.querySelector<HTMLElement>("[data-meant]"); if (box && meant) box.scrollTop = Math.max(0, meant.offsetTop - 60); }, [piece]);
  return (
    <aside className="docs-source" aria-label={file} onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
      <header><div><b>{file.split("/").slice(-1)[0]}</b><small>{file}</small></div><button type="button" ref={close} aria-label="Close the file" onClick={onClose}><X size={16} aria-hidden="true" /></button></header>
      {piece ? <div className="docs-lines" ref={lines}>{piece.lines.map((line, at) => {
        const number = piece.from + at;
        return <div key={number} data-meant={(number >= piece.at && number < piece.at + piece.long) || undefined}><i>{number}</i><code>{colouredCode(file, line)}</code></div>;
      })}</div> : <p>{piece === null ? "This file cannot be shown." : ""}</p>}
      {piece && <footer>Lines {piece.from} to {piece.from + piece.lines.length - 1} of {piece.whole}</footer>}
    </aside>
  );
}

function CopyForAgent({ page, content }: { page: DocumentationPage; content: Content }) {
  const [said, setSaid] = useState("Copy for an agent"), back = useRef(0);
  useEffect(() => () => window.clearTimeout(back.current), []);
  return <button type="button" className="docs-copy" onClick={() => {
    void navigator.clipboard.writeText(pageAsText(page, content.drawings)).then(() => setSaid("Copied"), () => setSaid("Not copied"));
    back.current = window.setTimeout(() => setSaid("Copy for an agent"), 1600);
  }}>{said}</button>;
}

function Topics({ of, onPage }: { of: Listed; onPage(id: string): void }) {
  return <section className="docs-topics"><h3>All topics</h3><div>{pagesOf(of).map(entry => entry.id && <div key={entry.id}><button type="button" onClick={() => onPage(entry.id!)}>{entry.name}</button>
    <ul>{entry.questions.slice(0, 3).map(question => <li key={question}><button type="button" onClick={() => onPage(entry.id!)}>{question}</button></li>)}</ul></div>)}</div></section>;
}

function useContent(id: string | null) {
  const [got, setGot] = useState<Readonly<{ id: string; content: Content | null }> | null>(null), [again, setAgain] = useState(0);
  useEffect(() => {
    if (!id) return;
    let on = true;
    contentOf(id).then(content => { if (on) setGot({ id, content }); }, () => { if (on) setGot({ id, content: null }); });
    return () => { on = false; };
  }, [id, again]);
  return { content: got?.id === id ? got?.content : undefined, retry: useCallback(() => setAgain(count => count + 1), []) };
}

/** The Knowledge Base of a project whose documentation is a shelf of its own. `place` is its address in the Nerve Center. */
export function Documentation({ place: address, onPlace, onRecords }: { place: string; onPlace(place: string): void; onRecords(): void }) {
  const place = useMemo(() => readingPlace(address), [address]);
  const { content, retry } = useContent(place.on === "page" ? place.of.id : null);
  const page = place.on === "page" ? content?.pages.find(entry => entry.id === place.page) ?? null : null;
  const [part, setPart] = useState(0), [file, setFile] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null), title = useRef<HTMLHeadingElement>(null);
  const spot = place.on === "page" ? place.page : place.on;
  useEffect(() => { scroller.current?.scrollTo?.({ top: 0 }); setPart(0); setFile(null); }, [spot]);
  useEffect(() => { if (page) title.current?.focus({ preventScroll: true }); }, [page]);
  const goes = useMemo<Goes>(() => ({ toPage: id => onPlace(sectionOfPage(id)), toDocumentation: id => onPlace(sectionOf(id)), toFile: setFile }), [onPlace]);
  const headings = () => [...scroller.current?.querySelectorAll<HTMLElement>("article h3") ?? []];
  const toPart = (at: number) => {
    const box = scroller.current, heading = headings()[at];
    if (box && heading) box.scrollTo({ top: box.scrollTop + heading.getBoundingClientRect().top - box.getBoundingClientRect().top - 26, behavior: calmly() });
  };
  const look = useKnowledgeColours() === "own" ? lookOf(place.on === "shelf" ? undefined : place.of.id) : undefined;
  const beside = place.on === "page" ? neighbours(place.of, place.page) : null;
  const step = (id: string | null, word: string): ReactNode => id ? <button type="button" onClick={() => goes.toPage(id)}><small>{word}</small>{pagesOf(place.on === "page" ? place.of : SHELF[0]).find(entry => entry.id === id)?.name}</button> : <span />;
  return (
    <div className="kb docs">
      <header className="kb-head">
        <h1 className="lens-project-wiki-title">Nerve Center</h1>
        <NerveHalves value="knowledge" onChange={half => { if (half === "records") onRecords(); }} />
        <ColoursChoice />
        {page && content && <CopyForAgent page={page} content={content} />}
      </header>
      {look && <style>{lookSheet(look)}</style>}
      <div className="docs-stage" data-documentation-look={look} data-shelf={place.on === "shelf" || undefined} data-file={file ? "" : undefined}>
        {place.on !== "shelf" && <Contents place={place} part={part} page={page} onPlace={onPlace} onPart={toPart} />}
        <div className="kb-page docs-page" ref={scroller} onScroll={({ currentTarget: box }) => {
          if (!page) return;
          const line = box.getBoundingClientRect().top + 140, ended = box.scrollTop + box.clientHeight > box.scrollHeight - 8;
          const next = ended ? page.parts.length - 1 : Math.max(0, headings().filter(heading => heading.getBoundingClientRect().top <= line).length - 1);
          if (next !== part) setPart(next);
        }}>
          {place.on === "shelf" ? <article>
            <h2><BookOpen size={34} strokeWidth={1.4} aria-hidden="true" />Documentation</h2>
            <p className="kb-lead">Nexus, the SDK and every plugin each have their own. They can be read without the others.</p>
            <Drawing drawing={SHELF_DRAWING} goes={goes} />
            <div className="docs-shelf">{SHELF.map(one => <Row key={one.id} of={one} onOpen={goes.toDocumentation} />)}</div>
          </article>
            : place.on === "beginning" ? <article data-beginning="">
              <Suspense fallback={<div className="docs-film-comes" />}><NexusTakenApart onOpen={goes.toPage} /></Suspense>
              <Topics of={place.of} onPage={goes.toPage} />
            </article>
              : page && content ? <article key={page.id}>
                <h2 ref={title} tabIndex={-1}>{page.title}</h2>
                <p className="kb-lead">{page.lead}</p>
                {page.parts.map(entry => <section key={entry.id}><h3>{entry.title}</h3><Blocks blocks={entry.blocks} drawings={content.drawings} goes={goes} /></section>)}
                <footer>{step(beside?.before ?? null, "Before")}{step(beside?.after ?? null, "Next")}</footer>
              </article>
                : content === null ? <article role="alert"><h2>This page did not open</h2><p className="kb-lead">The rest of the documentation is still there.</p><button type="button" className="kb-strong" onClick={retry}>Try again</button></article> : null}
        </div>
        {file && <Source file={file} onClose={() => setFile(null)} />}
      </div>
    </div>
  );
}
