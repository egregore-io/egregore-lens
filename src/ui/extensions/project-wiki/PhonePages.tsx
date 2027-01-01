import { useState, type ReactNode } from "react";
import { BookOpen, FileText, NotebookPen, Search } from "lucide-react";
import { PhoneCut, PhoneFind, PhoneGroup, PhoneMany, PhoneRow, PhoneSign } from "@/ui/design/patterns/phone";
import { Identicon } from "@/ui/design/primitives";
import type { ProjectDocSummary } from "@/ui/extensions/host";
import { PhonePageSigns } from "@/ui/workbench/frame/PhonePageSigns";
import { NerveCoverThumb } from "./NerveDecoHome";
import "./phonePages.css";

/** One page in a list: its cover, its name, what it is. */
export function PhonePageLine({ doc, section, line, unread, open }: { doc: Pick<ProjectDocSummary, "title">; section: string; line: ReactNode; unread?: boolean; open(): void }) {
  return <PhoneRow className="phone-page-line" lead={<NerveCoverThumb section={section} title={doc.title} size="row" />} title={doc.title} line={line}
    end={unread && <b>new</b>} onPress={open} />;
}

type Page = { doc: ProjectDocSummary; section: string; line: ReactNode; snippet?: string };

/** The pages of a project on the phone: what is new, then every kind, three of each at first. */
export function PhonePages({ halves, answers, query, onQuery, searching, found, empty, fresh, kinds, writers, writer, onWriter, isUnread, open, onTemplates, onBrief, onReport }: {
  halves?: ReactNode;
  /** Somebody answered a comment of the person. */
  answers: readonly { key: string; who: string; title: string; at: string; open(): void }[];
  query: string; onQuery(next: string): void; searching: boolean;
  found: readonly Page[];
  /** Said instead of the list: it loads, it could not be read, there is none. */
  empty: ReactNode;
  fresh: readonly Page[];
  kinds: readonly { id: string; label: string; pages: readonly Page[] }[];
  writers: readonly string[]; writer: string; onWriter(name: string): void;
  isUnread(doc: ProjectDocSummary): boolean;
  open(doc: ProjectDocSummary): void;
  onTemplates?(): void; onBrief(): void; onReport?(): void;
}) {
  const [finding, setFinding] = useState(Boolean(query));
  const row = ({ doc, section, line, snippet }: Page) => <PhonePageLine key={doc.path} doc={doc} section={section} line={snippet ?? line} unread={isUnread(doc)} open={() => open(doc)} />;
  return <div className="phone-pages">
    <PhonePageSigns><PhoneSign bare label="Find a page" lit={Boolean(query)} aria-pressed={finding}
      onClick={() => { if (finding) onQuery(""); setFinding(!finding); }}><Search aria-hidden="true" /></PhoneSign></PhonePageSigns>
    {finding && <PhoneFind label="Find a page" value={query} onChange={onQuery} onClose={() => { onQuery(""); setFinding(false); }} />}
    {halves}
    {empty}
    {searching ? <>
      <PhoneGroup title="Found" count={found.length} />
      {found.length ? <PhoneCut items={found} shown={12}>{row}</PhoneCut> : <p className="lens-phone-none">Nothing found. Try another word.</p>}
    </> : <>
      {answers.length > 0 && <PhoneGroup title="Answers to your comments" count={answers.length} />}
      {answers.map(({ key, who, title, at, open: go }) => <PhoneRow key={key} lead={<Identicon className="phone-page-face" seed={who} />} title={`${who} answered`} line={title} end={at} onPress={go} />)}
      {fresh.length > 0 && <><PhoneGroup title="New" count={fresh.length} /><PhoneCut items={fresh}>{row}</PhoneCut></>}
      {kinds.map(({ id, label, pages }) => <div key={id}><PhoneGroup title={label} count={pages.length} /><PhoneCut items={pages}>{row}</PhoneCut></div>)}
      {writers.length > 1 && <>
        <PhoneGroup title="Written by" />
        <PhoneMany label="Written by" chosen={new Set(writer ? [writer] : [])} onToggle={onWriter} choices={writers.map(name => ({ id: name, label: name }))} />
      </>}
      <PhoneGroup title="More" />
      <PhoneRow lead={<NotebookPen aria-hidden="true" size={20} />} title="New brief" onPress={onBrief} />
      {onReport && <PhoneRow lead={<FileText aria-hidden="true" size={20} />} title="Report of the last 24 hours" onPress={onReport} />}
      {onTemplates && <PhoneRow lead={<BookOpen aria-hidden="true" size={20} />} title="Sections and templates" onPress={onTemplates} />}
    </>}
  </div>;
}
