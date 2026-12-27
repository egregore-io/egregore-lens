// Where Skills begins: the packs one has, and those one could look at.
import { useMemo, type ReactNode } from "react";
import { ChevronRight, Plus } from "lucide-react";
import { RowButton, RowTabs } from "@/ui/design/patterns/settingRows";
import { PageHead } from "@/ui/features/app-pages/frame/PageHead";
import { fitsWords } from "./fitsWords";
import { PackSign } from "./PackDrawing";
import { insideWords, packFits, type Pack } from "./packShelf";
import { FindField } from "./ShelfParts";
import type { Skill } from "./skillShelf";

export type Looking = Readonly<{ at: "yours" | "more"; query: string; kind: string }>;
const [PACKS_AT_ONCE, SKILLS_AT_ONCE] = [60, 12];

const Card = ({ sign, title, from, says, foot, note, onOpen }: { sign: string; title: string; from: string; says: string; foot: string; note?: string; onOpen: () => void }) => (
  <button type="button" className="nx-pack-card" onClick={onOpen}>
    <span className="nx-pack-card-head"><PackSign name={sign} /><span><b>{title}</b><small>{from}</small></span></span>
    <span className="nx-pack-card-says">{says}</span>
    <span className="nx-pack-card-foot">{foot}{note ? <i>{note}</i> : null}</span>
  </button>
);

export function SkillPacks({ packs, own, looking, onLooking, onPack, onOwn, onSkill, onWrite, children }: {
  packs: readonly Pack[] | null;
  /** The skills of no pack. */
  own: readonly Skill[] | null;
  looking: Looking;
  onLooking: (looking: Looking) => void;
  onPack: (id: string, path?: string) => void;
  onOwn: () => void;
  onSkill: (id: string) => void;
  onWrite: () => void;
  /** What stands above the search. */
  children?: ReactNode;
}) {
  const words = looking.query.trim();
  const [have, listed] = useMemo(() => [packs?.filter((pack) => pack.have) ?? [], packs?.filter((pack) => pack.listed) ?? []], [packs]);
  const skills = useMemo(() => words ? [
    ...have.flatMap((pack) => pack.inside?.skills.filter(({ name, says }) => fitsWords(words, name, says)).map((skill) => ({ key: `${pack.id}/${skill.path}`, name: skill.name, says: skill.says, from: pack.title, open: () => onPack(pack.id, skill.path) })) ?? []),
    ...(own ?? []).filter((skill) => fitsWords(words, skill.title, skill.name, skill.says, skill.from)).map((skill) => ({ key: skill.id, name: skill.title, says: skill.says, from: "Your own", open: () => onSkill(skill.id) })),
  ] : [], [words, have, own, onPack, onSkill]);
  const fits = (pack: Pack) => !words || packFits(words, pack);
  const mine = have.filter(fits);
  // Looking for something one does not have shows where it could be had.
  const at = looking.at === "yours" && words && !mine.length && !skills.length ? "more" : looking.at;
  const kinds = useMemo(() => [...listed.reduce((counts, { kind }) => counts.set(kind, (counts.get(kind) ?? 0) + 1), new Map<string, number>())].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])), [listed]);
  const found = at === "yours" ? mine : listed.filter((pack) => (!looking.kind || pack.kind === looking.kind) && fits(pack));
  const several = new Set(have.map(({ program }) => program)).size > 1;
  return <>
    <PageHead title="Skills" say={at === "more" ? "Packs others have made. Look inside before you add one." : "What your agents can read when a job asks for it."} drawing="review" />
    {children}
    <div className="nx-shelf-bar">
      <RowTabs small label="Show" value={at} onChange={(next) => onLooking({ ...looking, at: next, kind: "" })}
        items={[{ id: "yours", label: "Yours", count: packs ? have.length : undefined }, { id: "more", label: "Find more", count: packs ? listed.length : undefined }]} />
      <FindField find="Find a pack or a skill" query={looking.query} onQuery={(query) => onLooking({ ...looking, query })} />
      {at === "yours" ? <RowButton kind="key" disabled={!own} onClick={onWrite}><Plus aria-hidden="true" />Write a skill</RowButton> : null}
    </div>
    {packs ? <>
      {at === "more" && kinds.length ? <RowTabs small label="Kind" value={looking.kind} onChange={(kind) => onLooking({ ...looking, at, kind })}
        items={[{ id: "", label: "All" }, ...kinds.map(([kind, count]) => ({ id: kind, label: kind, count }))]} /> : null}
      <p className="nx-shelf-tally">{at === "yours" && !words ? "Packs" : `${found.length} ${found.length === 1 ? "pack" : "packs"}`}</p>
      <div className="nx-pack-cards">
        {found.slice(0, PACKS_AT_ONCE).map((pack) => <Card key={pack.id} sign={pack.id} title={pack.title} from={pack.source} says={pack.says}
          foot={pack.inside ? insideWords(pack.inside) : pack.kind} onOpen={() => onPack(pack.id)}
          note={at === "more" ? pack.have ? "You have it" : undefined : !pack.on ? "Turned off" : several ? pack.programName : undefined} />)}
        {at === "yours" && !words && own ? <Card sign="your own" title="Your own" from="Written by you or kept in a folder" says="Skills that belong to no pack." foot={`${own.length} ${own.length === 1 ? "skill" : "skills"}`} onOpen={onOwn} /> : null}
      </div>
      {found.length > PACKS_AT_ONCE ? <p className="nx-shelf-tally">And {found.length - PACKS_AT_ONCE} more. Search, or choose a kind.</p> : null}
      {skills.length ? <section className="nx-pack-part">
        <h2>Skills you have <small>{skills.length}</small></h2>
        {skills.slice(0, SKILLS_AT_ONCE).map(({ key, name, says, from, open }) => <button key={key} type="button" className="nx-pack-row" data-from="" onClick={open}><b>{name}</b><span>{says}</span><small>{from}</small><ChevronRight aria-hidden="true" /></button>)}
        {skills.length > SKILLS_AT_ONCE ? <p className="nx-shelf-tally">And {skills.length - SKILLS_AT_ONCE} more. Write another word.</p> : null}
      </section> : null}
      {found.length || skills.length || (!words && at === "yours") ? null : <p className="lens-rows-none">Nothing like that. <RowButton kind="quiet" onClick={() => onLooking({ at, query: "", kind: "" })}>Show all</RowButton></p>}
    </> : <div className="nx-shelf-wait" data-lens-opening-pending="" />}
  </>;
}
