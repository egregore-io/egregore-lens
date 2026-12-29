import { Fragment, useEffect, useRef, type ReactNode } from "react";
import { ArrowLeft, Info, Pin, Settings, Shield } from "lucide-react";
import { OnOff, RowButton, RowGroup, SettingLine, SettingsLookContext, StateWord, type SettingsLook } from "@/ui/design/patterns/settingRows";
import { LineDrawing } from "@/ui/design/primitives/display/LineDrawing";
import { getRegisteredExtension, isCoreModuleId } from "@/stores/extensions";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { PageFrame } from "../frame/PageFrame";
import { PageHead } from "../frame/PageHead";
import { openSettingsLink } from "../settings/settingsLinks";
import { groupSettingsContributions, useSettingsContributions } from "../settings/settingsContribution";
import { usePlugins, LENS_ITSELF, waitingIn, type Asked, type AskedOf, type PluginEntry } from "./pluginList";
import { pluginWords } from "./pluginWords";
import { openPluginAccessArea, openPluginPage, usePluginAccessState } from "./pluginAccessStore";
import { ExtensionSurface } from "../frame/ExtensionSurface";
import { PagePartContext, publishPagePart, usePublishedPagePart } from "../frame/pagePart";
import { PLUGIN_PARTS, PluginIcon, pluginOpened, usePluginListStands, usePluginPageList } from "./PluginPageList";
import { DEFAULT_PINNED_EXTENSION_SURFACE_IDS, usePinnedExtensions } from "@/ui/features/projects/usePinnedExtensions";
import "./plugin-access.css";

const LOOK: SettingsLook = { rows: {} };

/** Opens the place a plugin works in, when it has one. */
function useOpenPlugin() {
  const navigation = useNavigation();
  return (id: string) => {
    const surface = placesOf(id).find((item) => item.preferredSlot === "main");
    return surface && (() => {
      pluginOpened(id);
      navigation.to({ kind: "extension-surface", extensionId: id, extensionSurfaceId: surface.id, params: {} });
    });
  };
}
/** What of a plugin a person can open. */
const placesOf = (id: string) => (getRegisteredExtension(id)?.surfaces ?? []).filter((surface) => surface.listed !== false);

/** The parts Lens is made of: all of them, one of them, and what they may do. */
export function PluginPages({ onReviewBack }: { onReviewBack: (fromRequest: boolean) => void }) {
  const { plugins, loaded, error, busy, canDecide, decide, setEnabled, retry } = usePlugins();
  const { tab, review, plugin: chosen, part: partId, item } = usePluginAccessState();
  const part = PLUGIN_PARTS.find(({ id }) => id === partId);
  const added = usePublishedPagePart();
  const shown = review ? review.pair.consumerId : chosen;
  const plugin = plugins.find((item) => item.id === shown);
  const page = useRef<HTMLDivElement>(null);
  const place = `${tab}/${plugin?.id ?? ""}/${partId}/${added && !added.keepsPlace ? added.here : ""}`;
  // A link that asked for one pair leads to that pair, each time it is pressed; every other page starts at its top.
  const askedOf = review?.pair.providerId;
  const pressed = review?.seq;
  useEffect(() => {
    page.current?.scrollTo?.({ top: 0 });
    if (askedOf && loaded) [...(page.current?.querySelectorAll<HTMLElement>("[data-asked-of]") ?? [])]
      .find((group) => group.dataset.askedOf === askedOf)?.scrollIntoView?.({ block: "start" });
  }, [place, askedOf, pressed, loaded]);
  const asking = plugins.flatMap((item) => item.asks.filter((asked) => waitingIn(asked).length).map((asked) => ({ item, asked })));
  const list = usePluginPageList({ sees: "page" });
  const listStands = usePluginListStands();
  return (
    <PageFrame list={list} page={page} elsewhere={listStands ? "shown" : "hidden"} here={part ? added?.here || part.label : plugin?.name ?? (tab === "access" ? "What they may do" : "")}>
        <SettingsLookContext.Provider value={LOOK}>
          <div className="lens-set lens-page-col lens-plugin-pages">
            {part ? <PagePartContext.Provider value={publishPagePart}><ExtensionSurface key={`${part.id}/${item ?? ""}`} surfaceId={part.surface} params={{}} updateParams={() => {}} /></PagePartContext.Provider> : <>
            {error ? <p role="alert" data-tone="bad" className="lens-plugin-problem">{error} <RowButton kind="quiet" onClick={retry}>Try again</RowButton></p> : null}
            {plugin ? <OnePlugin key={plugin.id} plugin={plugin} plugins={plugins} loaded={loaded} busy={busy} canDecide={canDecide} decide={decide} setEnabled={setEnabled}
              onBack={() => { if (review) onReviewBack(true); openPluginPage(null); }} backLabel={review?.returnOnBack ? "Back" : "Plugins"} />
              : tab === "access" ? <Access plugins={plugins} loaded={loaded} canDecide={canDecide} decide={decide} />
                : <Overview plugins={plugins} asking={asking} busy={busy} canDecide={canDecide} decide={decide} setEnabled={setEnabled} />}
            </>}
          </div>
        </SettingsLookContext.Provider>
    </PageFrame>
  );
}

type Decide = ReturnType<typeof usePlugins>["decide"];
type SetEnabled = ReturnType<typeof usePlugins>["setEnabled"];

function Overview({ plugins, asking, busy, canDecide, decide, setEnabled }: { plugins: readonly PluginEntry[]; asking: readonly { item: PluginEntry; asked: AskedOf }[]; busy: boolean; canDecide: boolean; decide: Decide; setEnabled: SetEnabled }) {
  const open = useOpenPlugin();
  return <>
    <PageHead title="Plugins" say="The parts Lens is made of." />
    {asking.map(({ item, asked }) => {
      const words = pluginWords(item.id)?.asks;
      const waiting = waitingIn(asked);
      return (
        <section key={`${item.id}/${asked.id}`} className="lens-plugin-asks" aria-label={`${item.name} asks for ${asked.name}`}>
          <p><PluginIcon id={item.id} />{item.name}</p>
          <h2>{words?.title ?? `May ${item.name} ${asked.id === LENS_ITSELF ? "see which plugins there are" : `work with ${asked.name}`}?`}</h2>
          <p>{words?.say ?? waiting.map((thing) => thing.name).join(", ")}</p>
          <div className="lens-row-actions">
            <RowButton kind="key" disabled={!canDecide} onClick={() => void decide(waiting, "allow")}>Allow</RowButton>
            <RowButton disabled={!canDecide} onClick={() => void decide(waiting, "deny")}>Don’t allow</RowButton>
            <RowButton kind="quiet" onClick={() => openPluginPage(item.id)}>Choose one by one</RowButton>
          </div>
        </section>
      );
    })}
    <RowGroup title="Installed" count={plugins.length} action={<RowButton kind="quiet" onClick={openPluginAccessArea}><Shield aria-hidden="true" />What they may do</RowButton>}>
      <ul className="lens-plugin-grid">
        {plugins.map((plugin) => {
          const start = plugin.failed || !plugin.enabled ? undefined : open(plugin.id);
          return (
            <li key={plugin.id}>
              <button type="button" className="lens-plugin-cell" onClick={start ?? (() => openPluginPage(plugin.id))}>
                <LineDrawing card name={pluginWords(plugin.id)?.drawing ?? "active"} />
                <span className="lens-plugin-name"><PluginIcon id={plugin.id} /><b>{plugin.name}</b></span>
                <small>{plugin.say}</small>
              </button>
              <span className="lens-plugin-state">
                <PluginState plugin={plugin} busy={busy} setEnabled={setEnabled} />
                <RowButton kind="icon" aria-label={`Details of ${plugin.name}`} title="Details" onClick={() => openPluginPage(plugin.id)}><Info aria-hidden="true" /></RowButton>
              </span>
            </li>
          );
        })}
      </ul>
    </RowGroup>
    <RowGroup title="More plugins" say="Nothing to add yet. Every plugin comes with Lens. New ones will show up here." />
  </>;
}

function PluginState({ plugin, busy, setEnabled }: { plugin: PluginEntry; busy: boolean; setEnabled: SetEnabled }) {
  if (plugin.failed) return <StateWord tone="bad">Did not start</StateWord>;
  if (isCoreModuleId(plugin.id)) return <StateWord>Always on</StateWord>;
  return (
    <OnOff
      label={`${plugin.name} enabled`}
      words={["On", "Off"]}
      value={plugin.enabled}
      disabled={busy}
      onChange={(next) => void setEnabled(plugin.id, next)}
    />
  );
}

const EFFECTS = { read: "Only reads", change: "Changes something", open: "Opens something", execute: "Runs something" };
/** Refused at once and taken back later are two decisions, and read as two. */
const REFUSED = { deny: "Not allowed", revoke: "Taken back", pending: "Not decided", allow: "Allowed" };

/** One button for each thing: how it is now, and a press changes it. What nobody decided shows both answers. */
function Things({ things, canDecide, decide }: { things: readonly Asked[]; canDecide: boolean; decide: Decide }) {
  return things.map((thing) => (
    <SettingLine key={thing.key} label={thing.name} stacked
      hint={thing.offered ? [thing.says, thing.effect && `${EFFECTS[thing.effect]}.`].filter(Boolean).join(" ") : thing.missing ?? "This is not there right now."}>
      {thing.state === "pending" && thing.offered ? <>
        <RowButton kind="quiet" disabled={!canDecide} aria-label={`Don’t allow: ${thing.name}`} onClick={() => void decide([thing], "deny")}>Don’t allow</RowButton>
        <RowButton disabled={!canDecide} aria-label={`Allow: ${thing.name}`} onClick={() => void decide([thing], "allow")}>Allow</RowButton>
      </> : <OnOff label={thing.name} words={["Allowed", REFUSED[thing.state]]} value={thing.state === "allow"} disabled={!canDecide || (!thing.offered && thing.state !== "allow")}
        onChange={(allowed) => void decide([thing], allowed ? "allow" : "revoke")} />}
    </SettingLine>
  ));
}

function AskedGroup({ title, asked, say, canDecide, decide }: { title: ReactNode; asked: AskedOf; say?: string; canDecide: boolean; decide: Decide }) {
  const refused = asked.things.filter((thing) => thing.offered && thing.state !== "allow");
  const allowed = asked.things.filter((thing) => thing.state === "allow");
  // What it wants the things for, and under it the things themselves.
  const requests = [...new Set(asked.wants.map((want) => want.request))];
  return (
    <RowGroup title={title} say={say} data-asked-of={asked.id} action={asked.things.length > 1 && (refused.length || allowed.length) ? (
      <RowButton kind="quiet" disabled={!canDecide} onClick={() => void (refused.length ? decide(refused, "allow") : decide(allowed, "revoke"))}>{refused.length ? "Allow all" : "Allow none"}</RowButton>
    ) : undefined}>
      {asked.notice ? <p className="lens-plugin-notice">{asked.notice}</p> : null}
      {requests.map((request) => <Fragment key={request}>
        {asked.wants.filter((want) => want.request === request).map((want) => (
          <SettingLine key={want.key} className="lens-plugin-want" label={want.feature} hint={want.reason}>
            <span className="lens-plugin-want-facts">{[want.required ? "Required" : "Optional", want.anyone && "Any plugin that has it", `Version ${want.version}`].filter(Boolean).join(" · ")}</span>
          </SettingLine>
        ))}
        <Things things={asked.things.filter((thing) => thing.request === request)} canDecide={canDecide} decide={decide} />
      </Fragment>)}
      <Things things={asked.things.filter((thing) => !thing.request)} canDecide={canDecide} decide={decide} />
    </RowGroup>
  );
}

function OnePlugin({ plugin, plugins, loaded, busy, canDecide, decide, setEnabled, onBack, backLabel }: {
  plugin: PluginEntry;
  plugins: readonly PluginEntry[];
  loaded: boolean;
  busy: boolean;
  canDecide: boolean;
  decide: Decide;
  setEnabled: SetEnabled;
  onBack: () => void;
  backLabel: string;
}) {
  const words = pluginWords(plugin.id);
  const navigation = useNavigation();
  const start = useOpenPlugin()(plugin.id);
  const settings = groupSettingsContributions(useSettingsContributions()).flatMap((group) => group.items).find((page) => page.owner === `plugin:${plugin.id}`);
  const { isPinned, togglePin } = usePinnedExtensions();
  // Projects, the Action Board and Nexus have a place there of their own.
  const places = placesOf(plugin.id);
  const more = places.filter((place) => place !== places.find((item) => item.preferredSlot === "main"));
  const pins = places.map(({ id, label }) => ({ id: `extension:${plugin.id}:${id}`, label })).filter(({ id }) => !DEFAULT_PINNED_EXTENSION_SURFACE_IDS.includes(id));
  const used = plugins.flatMap((other) => other.asks.filter((asked) => asked.id === plugin.id).map((asked) => ({ other, asked })));
  return (
    <div>
      <LineDrawing name={words?.drawing ?? "active"} className="lens-page-drawing" />
      <header className="lens-page-head" data-drawn="">
        <button type="button" className="lens-row-back" onClick={onBack}><ArrowLeft aria-hidden="true" />{backLabel}</button>
        <div className="lens-plugin-title">
          <span className="lens-plugin-mark"><PluginIcon id={plugin.id} /></span>
          <div><h1>{plugin.name}</h1><p>{plugin.say}</p></div>
        </div>
        <div className="lens-row-actions">
          {start && plugin.enabled ? <RowButton kind="key" aria-label={`Open ${plugin.name}`} onClick={start}>Open</RowButton> : null}
          <PluginState plugin={plugin} busy={busy} setEnabled={setEnabled} />
        </div>
      </header>
      {more.length ? <RowGroup title="Also opens">{more.map((place) => <SettingLine key={place.id} label={place.label}
        onOpen={() => navigation.to({ kind: "extension-surface", extensionId: plugin.id, extensionSurfaceId: place.id, params: {} })} />)}</RowGroup> : null}
      {words ? <RowGroup title="What it does"><Lines lines={words.does} /></RowGroup> : null}
      {plugin.asks.map((asked) => <AskedGroup key={asked.id} title={`With ${asked.name}`} asked={asked} say={words?.asks?.without} canDecide={canDecide} decide={decide} />)}
      {words ? <RowGroup title={plugin.asks.length ? "What it always may do" : "What it may do"}
        after={isCoreModuleId(plugin.id) ? "Lens can’t work without Nexus, so it stays on." : "This comes with the plugin."}><Lines lines={words.may} /></RowGroup> : null}
      {used.length ? <RowGroup title="Used by">
        {used.map(({ other, asked }) => {
          const allowed = asked.things.filter((thing) => thing.state === "allow").length;
          const waits = waitingIn(asked).length > 0;
          return (
            <SettingLine key={other.id} label={other.name} lead={<PluginIcon id={other.id} />} onOpen={() => openPluginPage(other.id)}
              hint={waits ? `Asks to work with ${plugin.name}.` : allowed ? `May do ${allowed} of ${asked.things.length} things.` : "Not allowed."}>
              {waits ? <StateWord tone="warn">Waits for you</StateWord> : null}
            </SettingLine>
          );
        })}
      </RowGroup> : null}
      <RowGroup title="About">
        {settings ? <SettingLine label="Settings" hint={`How ${plugin.name} works for you.`} lead={<Settings />} onOpen={() => openSettingsLink({ pageId: settings.route.pageId })} /> : null}
        {loaded ? <SettingLine label="Version">{plugin.version ?? "Part of Lens"}</SettingLine> : null}
        {pins.map(({ id, label }) => (
          <SettingLine key={id} label={pins.length > 1 ? `${label} in the folded sidebar` : "In the folded sidebar"} hint="Its icon stands there while the sidebar is small." lead={<Pin />}>
            <OnOff label={`${label} in the folded sidebar`} value={isPinned(id)} onChange={() => togglePin(id)} />
          </SettingLine>
        ))}
        {words ? <SettingLine label="Made by">Egregore, comes with Lens</SettingLine> : null}
      </RowGroup>
    </div>
  );
}

const Lines = ({ lines }: { lines: readonly string[] }) => <ul className="lens-plugin-lines">{lines.map((line) => <li key={line}>{line}</li>)}</ul>;

function Access({ plugins, loaded, canDecide, decide }: { plugins: readonly PluginEntry[]; loaded: boolean; canDecide: boolean; decide: Decide }) {
  const quiet = plugins.filter((plugin) => !plugin.asks.length);
  return <>
    <header className="lens-page-head">
      <button type="button" className="lens-row-back" onClick={() => openPluginPage(null)}><ArrowLeft aria-hidden="true" />Plugins</button>
      <h1>What plugins may do</h1>
      <p>What they ask of each other. Nothing happens until you allow it.</p>
    </header>
    {plugins.flatMap((plugin) => plugin.asks.map((asked) => (
      <AskedGroup key={`${plugin.id}/${asked.id}`} title={`${plugin.name} with ${asked.name}`} asked={asked} canDecide={canDecide} decide={decide} />
    )))}
    {loaded ? <RowGroup title="Nothing to decide">
      {quiet.map((plugin) => <SettingLine key={plugin.id} label={plugin.name} lead={<PluginIcon id={plugin.id} />} onOpen={() => openPluginPage(plugin.id)} />)}
    </RowGroup> : null}
  </>;
}
