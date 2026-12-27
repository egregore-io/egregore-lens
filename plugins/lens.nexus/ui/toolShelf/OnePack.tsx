// One pack: what is in it and where it comes from, and its files to read.
import { useEffect, useState } from "react";
import { ArrowUpRight, ChevronRight } from "lucide-react";
import { InnerHead, RowButton, RowTabs } from "@/ui/design/patterns/settingRows";
import { PackArt, PackSign } from "./PackDrawing";
import { PackFiles } from "./PackFiles";
import { alike, hookWords, isFinal, mayDo, problemWords, websiteOf, type FetchProblem, type Pack, type PackInside, type PackShelf } from "./packShelf";
import { plainAddress } from "./skillShelf";

export type PackPlace = Readonly<{ id: string; tab: "about" | "files"; path: string | null }>;
type Row = Readonly<{ key: string; name: string; says: string; path: string }>;

const day = (when: string) => { const date = new Date(when); return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString("en", { day: "numeric", month: "long", year: "numeric" }); };
const OutLink = ({ url, children }: { url: string; children: string }) => <a href={url} target="_blank" rel="noreferrer" title={url}>{children}<ArrowUpRight aria-hidden="true" /></a>;

/** A short list shows all of it at once. */
const FIRST = 5;
function Part({ title, rows, onFile }: { title: string; rows: readonly Row[]; onFile: (path: string) => void }) {
  const [all, setAll] = useState(false);
  if (!rows.length) return null;
  return (
    <section className="nx-pack-part">
      <h2>{title} <small>{rows.length}</small></h2>
      {rows.slice(0, all ? undefined : FIRST).map(({ key, name, says, path }) => path
        ? <button key={key} type="button" className="nx-pack-row" onClick={() => onFile(path)}><b>{name}</b><span>{says}</span><ChevronRight aria-hidden="true" /></button>
        : <div key={key} className="nx-pack-row"><b>{name}</b><span>{says}</span></div>)}
      {rows.length > FIRST ? <button type="button" className="nx-pack-more" onClick={() => setAll(!all)}>{all ? "Show less" : `Show all ${rows.length}`}</button> : null}
    </section>
  );
}

const rowsOf = (parts: PackInside["skills"]): Row[] => parts.map(({ name, says, path }) => ({ key: path, name, says, path }));

export function OnePack({ pack, packs, shelf, place, onPlace, onBack, aboutSkill }: {
  pack: Pack;
  packs: readonly Pack[];
  shelf: PackShelf;
  place: PackPlace;
  onPlace: (place: PackPlace) => void;
  onBack: () => void;
  aboutSkill: (pack: Pack, path: string) => (() => void) | undefined;
}) {
  const [inside, setInside] = useState<PackInside | null>(pack.inside);
  const [problem, setProblem] = useState<FetchProblem | null>(null);
  const [tries, setTries] = useState(0);
  const { look, fetch } = shelf;
  const { id, here, canFetch } = pack;
  const known = pack.inside !== null;
  useEffect(() => {
    if (known || !(here || canFetch)) return;
    let live = true;
    setProblem(null);
    (here ? look(id).then((found) => ({ inside: found, problem: null })) : fetch(id)).then((found) => { if (live) { setInside(found.inside); setProblem(found.problem); } }, () => { if (live) setProblem("failed"); });
    return () => { live = false; };
  }, [look, fetch, id, here, canFetch, known, tries]);
  const readable = here || (canFetch && inside !== null);
  const file = (path: string) => onPlace({ id: pack.id, tab: "files", path });
  const website = websiteOf(pack);
  const [since, updated] = [day(pack.added), day(pack.updated)];
  const more = alike(pack, packs);
  return (
    <div data-testid="nexus-one-pack">
      <PackArt name={pack.id} />
      <InnerHead back="Skills" onBack={onBack} />
      <header className="nx-pack-head">
        <PackSign name={pack.id} large />
        <div><h1>{pack.title}</h1>{pack.url ? <OutLink url={pack.url}>{pack.source}</OutLink> : <span>{pack.source}</span>}</div>
      </header>
      {readable ? <div className="nx-pack-tabs"><RowTabs label="What to see" value={place.tab} items={[{ id: "about", label: "Overview" }, { id: "files", label: "Files" }]} onChange={(tab) => onPlace({ ...place, tab })} /></div> : null}
      {readable && place.tab === "files" ? <PackFiles pack={pack} shelf={shelf} path={place.path} onPath={file} aboutSkill={(path) => aboutSkill(pack, path)} /> : <>
        <div className="nx-pack-two">
          <div>
            <p className="nx-pack-says">{pack.says || "It says nothing about itself."}</p>
            {inside ? <>
              <Part title="Skills" rows={rowsOf(inside.skills)} onFile={file} />
              <Part title="Agents" rows={rowsOf(inside.agents)} onFile={file} />
              <Part title="Commands" rows={rowsOf(inside.commands)} onFile={file} />
              <Part title="Runs by itself" rows={inside.hooks.map((hook) => ({ key: `${hook.event}/${hook.path}`, path: hook.path, ...hookWords(hook) }))} onFile={file} />
              <Part title="MCPs and helpers" rows={inside.servers.map(({ name, starts, host, mcp }) => ({ key: `${mcp}/${name}`, name, path: "", says: starts ? `Starts ${starts}` : host ? `Talks to ${host}` : "It does not say how it works" }))} onFile={file} />
            </> : problem ? <p className="nx-pack-note" role="alert">{here ? "Lens can’t look into this pack right now." : problemWords(problem)} {isFinal(problem) ? null : <RowButton kind="quiet" onClick={() => setTries(tries + 1)}>Try again</RowButton>}</p>
              : here ? null : canFetch ? <p className="nx-pack-note" role="status">Fetching it from github.com to show what is inside…</p>
              : <p className="nx-pack-note">This pack is not on this computer, so Lens can’t show yet what is inside. {pack.url ? <OutLink url={pack.url}>{`See it at ${pack.source}`}</OutLink> : null}</p>}
          </div>
          <dl className="nx-pack-facts">
            <div><dt>Source</dt><dd>{pack.url ? <OutLink url={pack.url}>{plainAddress(pack.url).split("/").slice(0, 3).join("/")}</OutLink> : "It does not say"}</dd></div>
            {inside ? <div><dt>What it may do</dt>{mayDo(inside).map(({ says, more: detail, asks }) => <dd key={says} data-warns={!asks || undefined}><span>{says}{detail ? <small>{detail}</small> : null}</span></dd>)}</div>
              : here ? null : <div><dt>What it may do</dt><dd>{canFetch && !problem ? "Shown once it is read" : "Lens can’t tell"}</dd></div>}
            {canFetch && inside ? <div><dt>Who has it</dt><dd>Nobody<small>Lens fetched it from github.com only to show it.</small></dd></div> : null}
            {pack.have ? <div><dt>Who has it</dt><dd>{pack.on ? `Every agent on ${pack.programName}` : <>Nobody<small>It is turned off in {pack.programName}.</small></>}</dd></div> : null}
            {pack.version || pack.commit ? <div><dt>Version</dt><dd>{pack.version || pack.commit.slice(0, 7)}{pack.version && pack.commit ? <small>{pack.commit.slice(0, 7)}</small> : null}</dd></div> : null}
            {since ? <div><dt>Yours since</dt><dd>{since}{updated && updated !== since ? <small>Updated {updated}</small> : null}</dd></div> : null}
            <div><dt>Kind</dt><dd>{pack.kind}</dd></div>
            {website ? <div><dt>Website</dt><dd><OutLink url={website.url}>{website.says}</OutLink></dd></div> : null}
          </dl>
        </div>
        {more.length ? <section className="nx-pack-part">
          <h2>More like this</h2>
          <div className="nx-pack-alike">{more.map((one) => <button key={one.id} type="button" onClick={() => onPlace({ id: one.id, tab: "about", path: null })}><PackSign name={one.id} /><span><b>{one.title}</b><small>{one.says}</small></span></button>)}</div>
        </section> : null}
      </>}
    </div>
  );
}
