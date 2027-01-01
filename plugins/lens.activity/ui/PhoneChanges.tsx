import { useState, type ReactNode } from "react";
import { ChevronRight, SlidersHorizontal } from "lucide-react";
import { PhoneCut, PhoneGroup, PhoneMany, PhoneRow, PhoneSign } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhonePageSigns } from "@/ui/workbench/frame/PhonePageSigns";
import { MakerFace } from "./changesParts";
import type { ChangeSummary } from "./changesStore";
import "./phoneChanges.css";

/** The words go on after the number of a ticket, so they begin small, unless they begin with somebody's name. */
function goesOn(text: string, { gate, makers, agents }: ChangeSummary) {
  const [word = ""] = text.split(/\W/, 1);
  const names = [gate?.turn, ...makers, ...agents.map(({ name }) => name)];
  return /^[A-Z][a-z]/.test(word) && !names.some(name => name?.split(" ")[0] === word) ? text[0].toLowerCase() + text.slice(1) : text;
}

/** The changes of a project on the phone: every stage a change goes through, with what is in it. */
export function PhoneChanges({ stages, subtitle, seedOf, open, merge, notices, branch, makers, maker, onMaker, history, refresh, more }: {
  stages: readonly { id: string; name: string; items: readonly ChangeSummary[] }[];
  subtitle(change: ChangeSummary): { text: string; stopped: boolean };
  seedOf(name: string): string | undefined;
  open(change: ChangeSummary): void;
  /** Some are ready: go through them, or let all of them in. */
  merge: { ready: number; busy: boolean; walk?(): void; all?(): void };
  notices: ReactNode;
  branch: ReactNode;
  makers: readonly (readonly [string, number])[]; maker: string | null; onMaker(name: string | null): void;
  history(): void; refresh?(): void;
  /** What stands below the stages: branches at work, old ones. */
  more: readonly { name: string; count: number; items: readonly ChangeSummary[] | null; open(): void; next?(): void }[];
}) {
  const [from, setFrom] = useState<Element | null>(null);
  const close = () => setFrom(null);
  usePhonePreview(from !== null, close);
  const row = (change: ChangeSummary) => {
    const { text, stopped } = subtitle(change), [first = "?"] = change.makers, turn = change.gate?.turn;
    const waits = turn === "You" ? change.gate?.waitingForAnswer || change.needsYou?.length ? "waits for your answer" : "you review it" : (change.tickets.length ? goesOn(text, change) : text) || (turn && `${turn} reads it`);
    return <PhoneRow key={change.changeKey} className="phone-change" data-waits={turn === "You" || stopped || undefined} onPress={() => open(change)}
      lead={<MakerFace name={first} seed={change.agents.find(({ name }) => name === first)?.avatarSeed ?? seedOf(first)} />}
      title={change.title} line={[change.tickets[0]?.ref, waits].filter(Boolean).join(", ")} />;
  };
  const some = stages.some(({ items }) => items.length > 0);
  return <>
    <PhonePageSigns><PhoneSign bare label="Which changes" lit={maker !== null} aria-haspopup="dialog" onClick={event => setFrom(event.currentTarget)}><SlidersHorizontal aria-hidden="true" /></PhoneSign></PhonePageSigns>
    {merge.ready > 0 && <div className="phone-change-merge">
      <p>{merge.ready} {merge.ready === 1 ? "change is" : "changes are"} ready to merge.</p>
      <button type="button" className="lens-phone-sheet-primary" disabled={!merge.walk} onClick={merge.walk}>Go through them</button>
      <button type="button" className="lens-phone-sheet-cancel" disabled={merge.busy} onClick={merge.all}>{merge.busy ? "Merging…" : "Approve all"}</button>
    </div>}
    {notices}
    {!some && <p className="lens-phone-none">No changes on the way.</p>}
    {stages.filter(({ items }) => items.length > 0).map(({ id, name, items }) => <div key={id}>
      <PhoneGroup title={name} count={items.length} />
      <PhoneCut items={items} keep={change => change.gate?.turn === "You"}>{row}</PhoneCut>
    </div>)}
    {more.filter(({ count }) => count > 0).map(({ name, count, items, open: show, next }) => <div key={name}>
      <PhoneGroup title={name} count={count} open={items !== null} onPress={show} />
      {items?.map(row)}
      {items && next && <button type="button" className="lens-phone-all" onClick={next}>Show more</button>}
    </div>)}
    <PhoneRow title="Everything so far" end={<ChevronRight aria-hidden="true" size={13} />} onPress={history} />
    {from && <PhoneSheet label="Which changes" from={from} onClose={close}>
      {branch && <><PhoneGroup title="On their way to" />{branch}</>}
      {makers.length > 1 && <><PhoneGroup title="Made by" />
        <PhoneMany label="Made by" chosen={new Set(maker ? [maker] : [])} choices={makers.map(([name, count]) => ({ id: name, label: `${name} ${count}`, mark: <MakerFace name={name} seed={seedOf(name)} small /> }))}
          onToggle={name => onMaker(maker === name ? null : name)} /></>}
      {merge.walk && !merge.ready && <button type="button" className="lens-phone-sheet-action" onClick={() => { close(); merge.walk!(); }}>What was merged</button>}
      {refresh && <button type="button" className="lens-phone-sheet-action" onClick={() => { close(); refresh(); }}>Read them again</button>}
    </PhoneSheet>}
  </>;
}
