import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Check } from "lucide-react";
import { PhoneKey, PhoneMain } from "@/ui/design/patterns/phone";
import { Textarea } from "@/ui/design/primitives";
import { useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";

type Written = { value: string; onChange(next: string): void };

/** Writing a ticket on the phone: the name large, more about it, then one line for each thing one can choose. */
export function PhoneTicketForm({ word, busy, ready, title, about, notes, rows, problem, says, children, onSubmit, onChange }: {
  /** What is being written, for the pill and the round key. */
  word: string;
  busy: boolean;
  /** There is enough to create it. */
  ready: boolean;
  title: Written;
  about: Written | null;
  /** What Lens says about the name: too short, or there is one like it. */
  notes: ReactNode;
  rows: readonly { id: string; label: string; icon: ReactNode; pick: ReactNode }[];
  problem: ReactNode; says: ReactNode;
  /** What is seldom needed. */
  children: ReactNode;
  onSubmit(event: FormEvent<HTMLFormElement>): void; onChange(): void;
}) {
  const [whole, setWhole] = useState(about === null);
  useSurfaceHeader(useMemo(() => ({ phoneEdge: true, identity: { title: `New ${word}` } }), [word]));
  return (
    <form aria-label={`New ${word}`} className="phone-ticket-form" onSubmit={onSubmit} onChange={onChange}>
      <fieldset className="lens-phone-page" disabled={busy} data-phone-scroll="">
        <Textarea bare className="phone-ticket-name" name="title" aria-label="Title" rows={1} required autoFocus placeholder="What is to do?"
          value={title.value} onChange={event => title.onChange(event.target.value)} />
        {notes}
        {about && <Textarea bare className="phone-ticket-about" aria-label="Story" rows={3} placeholder="More about it"
          value={about.value} onChange={event => about.onChange(event.target.value)} />}
        {rows.map(({ id, label, icon, pick }) => (
          <label key={id} className="lens-phone-row phone-ticket-pick">
            <span className="lens-phone-row-lead" aria-hidden="true">{icon}</span><b>{label}</b>{pick}
          </label>
        ))}
        {!whole && <button type="button" className="lens-phone-all" onClick={() => setWhole(true)}>More to say about it</button>}
        {/* Stays in the form while folded, so that nothing written in it is lost. */}
        <div className="phone-ticket-more" hidden={!whole && !problem}>{children}</div>
        {problem}
        {says && <p role="status">{says}</p>}
      </fieldset>
      <PhoneMain><PhoneKey large type="submit" label={`Create the ${word}`} disabled={!ready || busy}><Check aria-hidden="true" /></PhoneKey></PhoneMain>
    </form>
  );
}
