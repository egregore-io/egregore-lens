// Skills: pages of instructions agents read. They come in packs; what belongs to no pack is one's own.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Bot, Copy, Cpu, Globe, Hexagon, Layers, Network, Pencil, Plus, Trash2, Upload, type LucideIcon } from "lucide-react";
import { ConfirmDialog } from "@/ui/design/patterns/frames";
import { InnerHead, RowButton, RowGroup, SettingLine, TextField } from "@/ui/design/patterns/settingRows";
import { Textarea } from "@/ui/design/primitives/controls/Textarea";
import { usePagePart } from "@/ui/features/app-pages/frame/pagePart";
import { openPluginsPagePart, usePluginAccessState } from "@/ui/features/app-pages/plugin-access/pluginAccessStore";
import { AuthoredMarkdown } from "@/ui/features/chat/rendering/AuthoredMarkdown";
import type { NexusUi } from "../runtime";
import { fitsWords } from "./fitsWords";
import { sameMcp, useMcpShelf, type Mcp } from "./mcpShelf";
import { OnePack, type PackPlace } from "./OnePack";
import { usePackShelf, type Pack } from "./packShelf";
import { PLACE_ICONS, ShelfBar, agentOpener, WhoGroup, type Filter } from "./ShelfParts";
import { SkillPacks, type Looking } from "./SkillPacks";
import { plainAddress, readSkill, repositoryOf, reworded, skillName, useSkillShelf, type Skill, type SkillOrigin, type SkillShelf, type SkillText } from "./skillShelf";
import { nobodyHasIt, spoken } from "./whoHas";
import "./skillPacks.css";

const noOne = (skill: Skill) => nobodyHasIt(skill.who);
const FILTERS: readonly Filter<Skill>[] = [
  { id: "all", label: "All", fits: () => true },
  { id: "own", label: "Yours", fits: ({ origin }) => origin === "own" },
  { id: "web", label: "From the web", fits: ({ origin }) => origin === "web" },
  { id: "project", label: "A project’s", fits: ({ origin }) => origin === "project" },
  { id: "program", label: "The program’s own", fits: ({ origin }) => origin === "program" },
  { id: "lens", label: "From Lens", fits: ({ origin }) => origin === "lens" },
  { id: "nobody", label: "Nobody has it", fits: noOne },
];
const FROM: Readonly<Record<SkillOrigin, LucideIcon>> = { own: Pencil, web: Globe, project: Layers, program: Cpu, lens: Hexagon };

/** Agents that have the skill and not the MCP it works with. */
const lacking = (skill: Skill, mcps: readonly Mcp[]) => skill.needs.flatMap((need) => {
  const mcp = mcps.find((one) => sameMcp(one.id.slice(one.id.indexOf(":") + 1), need));
  const without = mcp ? skill.who.has.filter(({ agentId }) => !mcp.who.has.some((agent) => agent.agentId === agentId)) : [];
  return mcp && without.length ? [{ mcp, says: `${new Intl.ListFormat("en").format(without.map(({ name }) => name))} can’t use ${mcp.name}, and this skill needs it.` }] : [];
});

/** Where one is; without any of these, where Skills begins. */
type Place = Readonly<{ skill?: string; pack?: PackPlace; own?: boolean; adding?: boolean }>;

export function SkillPage({ ui }: { ui: NexusUi }) {
  const shelf = useSkillShelf(ui);
  const packShelf = usePackShelf(ui);
  const { mcps } = useMcpShelf(ui);
  const asked = usePluginAccessState().item;
  const [place, setPlace] = useState<Place>(asked ? { skill: asked } : {});
  const [looking, setLooking] = useState<Looking>({ at: "yours", query: "", kind: "" });
  const [ownShown, setOwnShown] = useState({ shown: "all", query: "" });
  const { packs } = packShelf;
  const all = shelf.skills;
  const own = useMemo(() => all && all.filter(({ inPack }) => !inPack), [all]);
  const skill = place.skill ? all?.find(({ id, name }) => id === place.skill || name === place.skill) : undefined;
  const pack = place.pack && packs?.find(({ id }) => id === place.pack!.id);
  usePagePart({ here: place.adding ? "Write a skill" : skill?.title ?? pack?.title ?? (place.own ? "Your own" : ""), home: () => setPlace({}), keepsPlace: true });

  // Each place begins at its top; the list one came from is where one left it.
  const root = useRef<HTMLDivElement>(null);
  const tops = useRef(new Map<string, number>());
  const where = place.adding ? "adding" : skill ? `skill/${skill.id}` : pack ? `pack/${pack.id}` : place.own ? "own" : "packs";
  const ready = where !== "packs" || Boolean(packs);
  useLayoutEffect(() => {
    const page = root.current?.closest(".lens-page-main");
    if (!page || !ready) return;
    page.scrollTop = where === "packs" || where === "own" ? tops.current.get(where) ?? 0 : 0;
    const keep = () => { tops.current.set(where, page.scrollTop); };
    page.addEventListener("scroll", keep, { passive: true });
    return () => page.removeEventListener("scroll", keep);
  }, [where, ready]);

  const openPack = useCallback((id: string, path?: string) => setPlace({ pack: { id, tab: path ? "files" : "about", path: path ?? null } }), []);
  const openSkill = useCallback((id: string) => setPlace((now) => ({ ...now, skill: id })), []);
  const aboutSkill = (from: Pack, path: string) => {
    const id = from.inside?.skills.find((one) => one.path === path)?.id;
    return id && all?.some((one) => one.id === id) ? () => openSkill(id) : undefined;
  };
  const problem = [shelf, packShelf].map(({ error, again }, index) => error ? <p key={index} role="alert" data-tone="bad" className="nx-shelf-problem">{error} <RowButton kind="quiet" onClick={() => void again()}>Try again</RowButton></p> : null);
  const trouble = place.adding || skill || pack ? [] : (all ?? []).flatMap((item) => lacking(item, mcps ?? []).map((one) => ({ item, ...one })));
  return (
    <div ref={root}>
      {problem}
      {place.adding ? <AddSkill shelf={shelf} onBack={() => setPlace({})} onAdded={(id) => setPlace({ own: true, skill: id })} />
        : skill ? <OneSkill key={skill.id} ui={ui} skill={skill} mcps={mcps} shelf={shelf} back={pack?.title ?? (place.own ? "Your own" : "Skills")}
          onBack={() => setPlace(({ skill: _left, ...from }) => from)} onOpen={(id) => setPlace({ own: true, skill: id })} />
          : pack && packs ? <OnePack key={pack.id} pack={pack} packs={packs} shelf={packShelf} place={place.pack!} onPlace={(next) => setPlace({ pack: next })} onBack={() => setPlace({})} aboutSkill={aboutSkill} />
            : place.own ? <OwnSkills skills={own} {...ownShown} onShown={setOwnShown} onBack={() => setPlace({})} onOpen={openSkill} onWrite={() => setPlace({ adding: true })} />
              : <SkillPacks packs={packs} own={own} looking={looking} onLooking={setLooking} onPack={openPack} onOwn={() => setPlace({ own: true })} onSkill={openSkill} onWrite={() => setPlace({ adding: true })}>
                {trouble.length ? (
                  <section className="nx-shelf-need" aria-label="Needs you">
                    <h2>{trouble.length === 1 ? "One thing needs you" : `${trouble.length} things need you`}</h2>
                    {trouble.map(({ item, mcp, says }) => <SettingLine key={`${item.id}/${mcp.id}`} label={item.title} hint={says} onOpen={() => openPluginsPagePart("mcps", mcp.id)} />)}
                  </section>
                ) : null}
              </SkillPacks>}
    </div>
  );
}

/** The skills of no pack: those written in Lens, and those that lie in a folder a program looks into. */
function OwnSkills({ skills, shown, query, onShown, onBack, onOpen, onWrite }: {
  skills: readonly Skill[] | null;
  shown: string;
  query: string;
  onShown: (shown: { shown: string; query: string }) => void;
  onBack: () => void;
  onOpen: (id: string) => void;
  onWrite: () => void;
}) {
  const words = query.trim();
  const fits = (FILTERS.find(({ id }) => id === shown) ?? FILTERS[0]).fits;
  const all = skills ?? [];
  const found = all.filter((item) => fits(item) && (!words || fitsWords(words, item.title, item.says, item.from, item.whoSays, item.url ?? "")));
  return <>
    <InnerHead back="Skills" onBack={onBack} title="Your own" say="Skills that belong to no pack: written by you, or kept in a folder." />
    <ShelfBar find="Find a skill" query={query} onQuery={(next) => onShown({ shown, query: next })} items={skills} filters={FILTERS} shown={shown} onShow={(next) => onShown({ shown: next, query })}>
      <RowButton kind="key" disabled={!skills} onClick={onWrite}><Plus aria-hidden="true" />Write a skill</RowButton>
    </ShelfBar>
    {skills ? <>
      <p className="nx-shelf-tally">{words || shown !== "all" ? `${found.length} of ${all.length}` : `${all.length} ${all.length === 1 ? "skill" : "skills"}`}</p>
      <div className="nx-shelf-cards">
        {found.map((item) => {
          const [From, Who] = [FROM[item.origin], item.whoIs === "agent" ? Bot : PLACE_ICONS[item.whoIs]];
          return (
            <article key={item.id} className="nx-shelf-card" data-off={noOne(item) || undefined}>
              <span><From aria-hidden="true" />{item.url && item.origin === "web" ? <RepositoryLink url={item.url} /> : <span>{item.from}</span>}</span>
              <b><button type="button" onClick={() => onOpen(item.id)}>{item.title}</button></b>
              <small>{item.says}</small>
              <span title={item.whoSays}><Who aria-hidden="true" /><span>{item.whoSays}</span></span>
            </article>
          );
        })}
      </div>
      {found.length ? null : <p className="lens-rows-none">Nothing like that. <RowButton kind="quiet" onClick={() => onShown({ shown: "all", query: "" })}>Show all</RowButton></p>}
    </> : <div className="nx-shelf-wait" data-lens-opening-pending="" />}
  </>;
}

/** A longer page shows its beginning first. */
const LONG = 2400;

function OneSkill({ ui, skill, mcps, shelf, back, onBack, onOpen }: { ui: NexusUi; skill: Skill; mcps: readonly Mcp[] | null; shelf: SkillShelf; back: string; onBack: () => void; onOpen: (id: string) => void }) {
  const [page, setPage] = useState<SkillText | null>(null);
  const [failed, setFailed] = useState(false);
  const [whole, setWhole] = useState(false);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState(false);
  const { read, busy } = shelf;
  useEffect(() => {
    let live = true;
    read(skill).then((text) => { if (live) { setPage(text); setFailed(false); } }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [read, skill]);
  const onAgent = agentOpener(ui);
  const { madeFrom, origin, remove, url, who } = skill;
  const kept = skill.text !== undefined;
  const text = page?.text;
  const said = text ? readSkill(text) : null;
  const copy = async () => { const id = text ? await shelf.copy(skill, text) : null; if (id) onOpen(id); };
  const trouble = lacking(skill, mcps ?? []);
  return (
    <div data-testid="nexus-one-skill">
      <InnerHead back={back} onBack={onBack} title={skill.title} say={<>
        {said?.says || skill.says}
        {url ? <span className="nx-skill-from"><RepositoryLink url={url} /></span> : null}
      </>} />
      <WhoGroup title="Who has it" who={who} busy={busy} change={(run) => void shelf.change(run)} onAgent={onAgent} />
      <RowGroup title="What it says"
        action={!said || editing ? undefined : origin === "own" ? <RowButton disabled={busy} onClick={() => setEditing(true)}><Pencil aria-hidden="true" />Change</RowButton>
          : skill.moreFiles ? undefined : <RowButton disabled={busy} onClick={() => void copy()}><Copy aria-hidden="true" />Make my own copy</RowButton>}
        after={editing || origin === "own" ? undefined : skill.moreFiles ? "It brings more files than this page, so Lens can’t copy it yet." : "Somebody else keeps this one up to date. Make your own copy to change it."}>
        {!said ? <div className="nx-skill-text">{failed ? "Lens can’t read this page right now." : page ? "This page is too long to show here." : null}</div>
          : editing ? <SkillForm says={kept ? said.says : undefined} body={said.body} busy={busy} onCancel={() => setEditing(false)} onSave={async (says, body) => {
            const next = kept && text ? reworded(text, says, body) : `${said.head}${said.head ? "\n" : ""}${body}\n`;
            if (page && await shelf.save(skill, next, page)) setEditing(false);
          }} />
            : <>
              <div className="nx-skill-text" data-folded={(!whole && said.body.length > LONG) || undefined}><AuthoredMarkdown content={said.body} relativeLinksAsText referencesAsText={origin !== "own"} /></div>
              {said.body.length > LONG ? <div className="lens-row-actions"><RowButton kind="quiet" onClick={() => setWhole(!whole)}>{whole ? "Show less" : "Show all of it"}</RowButton></div> : null}
            </>}
      </RowGroup>
      {skill.needs.length ? <RowGroup title="Needs">{skill.needs.map((need) => {
        const mcp = mcps?.find((one) => sameMcp(one.id.slice(one.id.indexOf(":") + 1), need));
        return <SettingLine key={need} label={mcp?.name ?? need} lead={<Network />} onOpen={mcp ? () => openPluginsPagePart("mcps", mcp.id) : undefined}
          hint={trouble.find((one) => one.mcp === mcp)?.says ?? (mcp || !mcps ? "An MCP." : "An MCP that is not on this computer.")} />;
      })}</RowGroup> : null}
      <RowGroup title="About">
        <SettingLine label="Comes from">{kept ? "You, written in Lens" : origin === "own" ? "Your own folder" : url && origin === "web" ? <span className="nx-skill-from"><RepositoryLink url={url} /></span> : skill.from}</SettingLine>
        {madeFrom ? <SettingLine label="Made from" stacked><span className="nx-shelf-from nx-skill-from">{/^https?:/.test(madeFrom) ? <Address url={madeFrom} /> : madeFrom}</span></SettingLine> : null}
        {/* lens-id-allow: skill filesystem path shown under Lies in */}
        {kept ? null : <SettingLine label="Lies in" wide><span className="nx-shelf-from">{skill.id}</span></SettingLine>}
      </RowGroup>
      {remove ? <div className="lens-row-actions"><RowButton kind="quiet" disabled={busy} onClick={() => setRemoving(true)}><Trash2 aria-hidden="true" />Remove</RowButton></div> : null}
      <ConfirmDialog open={removing} destructive title={`Remove ${skill.title}?`} confirmLabel="Remove" busy={busy} onCancel={() => setRemoving(false)}
        description="Its text goes with it. Agents that run now keep it until they start again."
        onConfirm={async () => { setRemoving(false); if (remove && await shelf.change(remove)) onBack(); }} />
    </div>
  );
}

const Address = ({ url }: { url: string }) => <a href={url} target="_blank" rel="noreferrer">{plainAddress(url)}<ArrowUpRight aria-hidden="true" /></a>;

/** Leads to the very folder; the words only say whose it is. */
const RepositoryLink = ({ url }: { url: string }) => <a href={url} target="_blank" rel="noreferrer" title={url}><span>From {repositoryOf(url)}</span><ArrowUpRight aria-hidden="true" /></a>;

/** Programs take a page of this size. */
const MOST = 60_000;

/** The words of a skill. A page from a folder keeps its own first lines, so there only the instructions are asked for. */
function SkillForm({ title, says, body = "", busy, onCancel, onSave }: {
  /** Asked for only when it is new. */
  title?: string;
  says?: string;
  body?: string;
  busy: boolean;
  onCancel: () => void;
  onSave: (says: string, body: string, title: string) => Promise<void>;
}) {
  const [name, setName] = useState(title ?? "");
  const [when, setWhen] = useState(says ?? "");
  const [what, setWhat] = useState(body);
  const [wrong, setWrong] = useState("");
  const save = () => {
    const problem = title !== undefined && !skillName(name) ? "Give it a name with letters." : says !== undefined && !when.trim() ? "Say when to use it."
      : !what.trim() ? "Say what to do." : new Blob([what]).size > MOST ? "This is too long for one skill." : "";
    setWrong(problem);
    if (!problem) void onSave(when.trim(), what.trim(), name.trim());
  };
  return (
    <form className="nx-skill-form" onSubmit={(event) => { event.preventDefault(); save(); }}>
      {title === undefined ? null : <SettingLine label="Name" wide><TextField autoFocus aria-label="Name" placeholder="For example Thank-you letters" maxLength={60} value={name} onChange={(event) => setName(event.target.value)} /></SettingLine>}
      {says === undefined ? null : <SettingLine label="When to use it" hint="One line. An agent chooses by it." wide><TextField aria-label="When to use it" placeholder="When somebody has bought something" maxLength={400} value={when} onChange={(event) => setWhen(event.target.value)} /></SettingLine>}
      <SettingLine label="What to do" wide><Textarea className="lens-row-field" autoFocus={title === undefined} aria-label="What to do" placeholder="Say thank you, name what they bought, and keep it short." rows={14} value={what} onChange={(event) => setWhat(event.target.value)} /></SettingLine>
      {wrong ? <p role="alert" data-tone="bad" className="lens-rows-after">{wrong}</p> : null}
      <div className="lens-row-actions" data-end=""><RowButton kind="quiet" onClick={onCancel}>Cancel</RowButton><RowButton kind="key" type="submit" disabled={busy}>Save</RowButton></div>
    </form>
  );
}

function AddSkill({ shelf, onBack, onAdded }: { shelf: SkillShelf; onBack: () => void; onAdded: (id: string) => void }) {
  const [file, setFile] = useState<Readonly<{ name: string; title: string; says: string; body: string }> | null>(null);
  const [wrong, setWrong] = useState("");
  const choose = useRef<HTMLInputElement>(null);
  /** Puts its words into the form, where they can be read before anything is kept. */
  const take = async (chosen: File) => {
    const text = chosen.size > MOST ? "" : await chosen.text().catch(() => "");
    const { head, says, body } = readSkill(text);
    const usable = body && !text.includes("\0");
    setWrong(usable ? "" : chosen.size > MOST ? "This file is too long for one skill." : "Lens can’t read words in this file.");
    if (usable) setFile({ name: chosen.name, title: spoken(/^name:[ \t]*(.+)$/m.exec(head)?.[1].trim().replace(/^(["'])(.*)\1$/, "$2") ?? chosen.name.replace(/\.[^.]*$/, "")), says, body });
  };
  return <>
    <InnerHead back="Skills" onBack={onBack} title="Write a skill" say="In your own words, as you would explain it to a colleague. Nobody has it until you choose who." />
    <div className="lens-row-actions">
      <RowButton onClick={() => choose.current?.click()}><Upload aria-hidden="true" />Take it from a file</RowButton>
      <input ref={choose} type="file" hidden aria-label="A file with a skill" accept=".md,.markdown,.txt,text/markdown,text/plain"
        onChange={(event) => { const [chosen] = event.target.files ?? []; event.target.value = ""; if (chosen) void take(chosen); }} />
    </div>
    {wrong ? <p role="alert" data-tone="bad" className="lens-rows-after">{wrong}</p> : file ? <p role="status" className="lens-rows-after">From {file.name}. Read it before you save it. Lens takes only the words, no other files.</p> : null}
    <SkillForm key={file ? `${file.name}/${file.body.length}` : ""} title={file?.title ?? ""} says={file?.says ?? ""} body={file?.body} busy={shelf.busy} onCancel={onBack}
      onSave={async (says, body, title) => { const id = await shelf.add(title, says, body, file ? `The file ${file.name}` : undefined); if (id) onAdded(id); }} />
  </>;
}
