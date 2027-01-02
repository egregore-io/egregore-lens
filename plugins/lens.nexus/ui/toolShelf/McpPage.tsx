// MCPs: what agents have to work with. A list, because one compares whether they work.
import { useState } from "react";
import { ChevronRight, RotateCw, Trash2 } from "lucide-react";
import { ConfirmDialog } from "@/ui/design/patterns/frames";
import { InnerHead, OnOff, RowButton, RowGroup, SettingLine, StateWord } from "@/ui/design/patterns/settingRows";
import { PageHead } from "@/ui/features/app-pages/frame/PageHead";
import { usePagePart } from "@/ui/features/app-pages/frame/pagePart";
import { openPluginsPagePart, usePluginAccessState } from "@/ui/features/app-pages/plugin-access/pluginAccessStore";
import { openMcpAccessSettings } from "../nexusSettingsCommands";
import type { NexusUi } from "../runtime";
import { useMcpShelf, type Mcp } from "./mcpShelf";
import { fitsWords } from "./fitsWords";
import { agentOpener, ShelfBar, WhoGroup, type Filter } from "./ShelfParts";
import { nobodyHasIt, spoken, whoInWords, type Agent } from "./whoHas";

/** One that nobody has troubles nobody. */
const needsYou = (mcp: Mcp) => mcp.state === "silent" && !nobodyHasIt(mcp.who);
const FILTERS: readonly Filter<Mcp>[] = [
  { id: "all", label: "All", fits: () => true },
  { id: "need", label: "No answer", fits: needsYou },
  { id: "every", label: "For everyone", fits: ({ who }) => who.all },
  { id: "some", label: "For some", fits: ({ who }) => !who.all && !nobodyHasIt(who) },
  { id: "nobody", label: "Nobody has it", fits: ({ who }) => nobodyHasIt(who) },
];

function Answer({ state }: { state: Mcp["state"] }) {
  return state === "works" ? <StateWord tone="good">Works</StateWord> : state === "silent" ? <StateWord tone="warn">No answer</StateWord> : <StateWord>Not known</StateWord>;
}

function State({ mcp }: { mcp: Mcp }) {
  if (nobodyHasIt(mcp.who)) return <StateWord>Off</StateWord>;
  return <Answer state={mcp.state} />;
}

export function McpPage({ ui }: { ui: NexusUi }) {
  const shelf = useMcpShelf(ui);
  const [shown, setShown] = useState("all");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(usePluginAccessState().item);
  const all = shelf.mcps ?? [];
  const mcp = all.find(({ id }) => id === open);
  usePagePart({ here: mcp?.name ?? "", home: () => setOpen(null) });
  const change = (run: () => Promise<unknown>) => void shelf.change(run);
  const onAgent = agentOpener(ui);
  const problem = shelf.error ? <p role="alert" data-tone="bad" className="nx-shelf-problem">{shelf.error} <RowButton kind="quiet" onClick={() => void shelf.again()}>Try again</RowButton></p> : null;

  if (mcp) return <>{problem}<OneMcp key={mcp.id} ui={ui} mcp={mcp} busy={shelf.busy} change={change} onAgent={onAgent} onBack={() => setOpen(null)}
    onRemove={async (remove) => { if (await shelf.change(remove)) setOpen(null); }} /></>;
  const asked = query.trim();
  const fits = (FILTERS.find(({ id }) => id === shown) ?? FILTERS[0]).fits;
  const found = all.filter((item) => fits(item) && (!asked || fitsWords(asked, item.name, item.says, whoInWords(item.who), item.from.value)));
  const silent = all.filter(needsYou);
  return <>
    <PageHead title="MCPs" say="An MCP gives your agents something more to work with, such as a browser or your calendar." drawing="active" />
    {problem}
    {silent.length ? (
      <section className="nx-shelf-need" aria-label="No answer">
        <h2>{silent.length === 1 ? "One does not answer" : `${silent.length} do not answer`}</h2>
        {silent.map((item) => <SettingLine key={item.id} label={item.name} onOpen={() => setOpen(item.id)}
          hint={`${item.stateSays} ${item.who.has.length ? `${new Intl.ListFormat("en").format(item.who.has.map(({ name }) => name))} can’t use it now.` : ""}`} />)}
      </section>
    ) : null}
    <ShelfBar find="Find an MCP" query={query} onQuery={setQuery} items={shelf.mcps} filters={FILTERS} shown={shown} onShow={setShown} />
    {shelf.mcps ? <>
      <p className="nx-shelf-tally">{asked || shown !== "all" ? `${found.length} of ${all.length}` : `${all.length} ${all.length === 1 ? "MCP" : "MCPs"}`}</p>
      <div className="nx-shelf-list">
        {found.map((item) => (
          <button key={item.id} type="button" className="nx-shelf-line" data-off={nobodyHasIt(item.who) || undefined} onClick={() => setOpen(item.id)}>
            <span><b>{item.name}</b><small>{item.says}</small></span>
            <span title={whoInWords(item.who)}>{whoInWords(item.who)}</span>
            <State mcp={item} />
            <ChevronRight aria-hidden="true" />
          </button>
        ))}
        {found.length ? null : <p className="lens-rows-none">Nothing like that. <RowButton kind="quiet" onClick={() => { setQuery(""); setShown("all"); }}>Show all</RowButton></p>}
      </div>
    </> : <div className="nx-shelf-wait" data-lens-opening-pending="" />}
  </>;
}

const FEW = 6;

function OneMcp({ ui, mcp, busy, change, onAgent, onBack, onRemove }: {
  ui: NexusUi;
  mcp: Mcp;
  busy: boolean;
  change: (run: () => Promise<unknown>) => void;
  onAgent: (agent: Agent) => void;
  onBack: () => void;
  onRemove: (remove: () => Promise<unknown>) => Promise<void>;
}) {
  const [more, setMore] = useState(false);
  const [removing, setRemoving] = useState(false);
  const { ask, can, remove, shared, who } = mcp;
  const shown = more || can.length <= FEW ? can : can.slice(0, FEW);
  return (
    <div data-testid="nexus-one-mcp">
      <InnerHead back="MCPs" onBack={onBack} title={mcp.name} say={mcp.says} />
      <WhoGroup title="Who may use it" who={who} busy={busy} change={change} onAgent={onAgent} />
      <RowGroup title="What it can do" count={can.length || undefined}
        after={!can.length ? "It says so when it answers." : !shared ? "Lens can only turn off this MCP as a whole." : who.fixed ? undefined : "Off here means off for everyone."}>
        {shown.map((ability) => (
          <SettingLine key={ability.name} label={ability.name} hint={ability.says}>
            {ability.turn ? <OnOff label={ability.name} value={ability.on} disabled={busy} onChange={(on) => change(() => ability.turn!(on))} /> : null}
          </SettingLine>
        ))}
        {can.length > FEW ? <div className="lens-row-actions"><RowButton kind="quiet" onClick={() => setMore(!more)}>{more ? "Show fewer" : `Show all ${can.length}`}</RowButton></div> : null}
      </RowGroup>
      {mcp.neededBy.length ? <RowGroup title="Skills that need it">{mcp.neededBy.map((name) => <SettingLine key={name} label={spoken(name)} onOpen={() => openPluginsPagePart("skills", name)} />)}</RowGroup> : null}
      <RowGroup title="Connection">
        <SettingLine label="Now" hint={mcp.stateSays} stacked><Answer state={mcp.state} />{ask ? <RowButton disabled={busy} onClick={() => change(ask)}><RotateCw aria-hidden="true" />Ask again</RowButton> : null}</SettingLine>
        <SettingLine label={mcp.from.label} stacked><span className="nx-shelf-from">{mcp.from.value || "Not said"}</span></SettingLine>
        {shared ? <SettingLine label="Who changed what" hint="Every change, and who made it."
          onOpen={() => openMcpAccessSettings(ui, { tab: "history" })} /> : null}
      </RowGroup>
      {remove ? <div className="lens-row-actions"><RowButton kind="quiet" disabled={busy} onClick={() => setRemoving(true)}><Trash2 aria-hidden="true" />Remove</RowButton></div> : null}
      <ConfirmDialog open={removing} destructive title={`Remove ${mcp.name}?`} confirmLabel="Remove" busy={busy} onCancel={() => setRemoving(false)}
        description={`${who.has.length ? `${new Intl.ListFormat("en").format(who.has.map(({ name }) => name))} can’t use it any more.` : "No agent uses it now."} Its address and its key go with it.`}
        onConfirm={() => { setRemoving(false); if (remove) void onRemove(remove); }} />
    </div>
  );
}
