import { useState, type ReactNode } from "react";
import { Search, SlidersHorizontal } from "lucide-react";
import { PhoneCut, PhoneFind, PhoneRow, PhoneSign } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhonePageSigns } from "@/ui/workbench/frame/PhonePageSigns";

/** What is talked about in a project, the latest first. */
export function PhoneThreads({ query, onQuery, choices, narrowed, problems, nothing, threads, reading }: {
  query: string; onQuery(next: string): void;
  /** What the card behind the second sign holds. */
  choices: ReactNode; narrowed: boolean;
  problems: ReactNode; nothing: ReactNode;
  threads: readonly { key: string; mark: ReactNode; title: string; line: string; at: string; open(): void }[];
  /** One that has no page of its own. */
  reading?: { title: string; body: ReactNode; close(): void };
}) {
  const [finding, setFinding] = useState(Boolean(query));
  const [from, setFrom] = useState<Element | null>(null);
  const close = () => { setFrom(null); reading?.close(); };
  usePhonePreview(from !== null || !!reading, close);
  return <>
    <PhonePageSigns>
      <PhoneSign bare label="Find a thread" lit={Boolean(query)} aria-pressed={finding} onClick={() => { if (finding) onQuery(""); setFinding(!finding); }}><Search aria-hidden="true" /></PhoneSign>
      <PhoneSign bare label="Which threads" lit={narrowed} aria-haspopup="dialog" onClick={event => setFrom(event.currentTarget)}><SlidersHorizontal aria-hidden="true" /></PhoneSign>
    </PhonePageSigns>
    {finding && <PhoneFind label="Find a thread" value={query} onChange={onQuery} onClose={() => { onQuery(""); setFinding(false); }} />}
    {problems}
    {nothing && <p className="lens-phone-none">{nothing}</p>}
    <PhoneCut items={threads} shown={8}>{({ key, mark, title, line, at, open }) =>
      <PhoneRow key={key} className="phone-project-ticket phone-project-thread" lead={mark} title={title} line={line} end={at} onPress={open} />}</PhoneCut>
    {from && <PhoneSheet label="Which threads" from={from} onClose={() => setFrom(null)}>{choices}</PhoneSheet>}
    {reading && <PhoneSheet label={reading.title} onClose={reading.close}><div className="phone-project-reading">{reading.body}</div></PhoneSheet>}
  </>;
}
