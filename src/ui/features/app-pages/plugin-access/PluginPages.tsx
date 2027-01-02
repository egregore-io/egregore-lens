import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { Picture } from "@/ui/theme-views/Picture";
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
import { openPluginAccessArea, openPluginPage, openPluginsPagePart, usePluginAccessState, type PluginsPagePart } from "./pluginAccessStore";
import { ExtensionSurface } from "../frame/ExtensionSurface";
import { PagePartContext, publishPagePart, usePublishedPagePart } from "../frame/pagePart";
import { PLUGIN_PARTS, PluginIcon, pluginOpened, usePluginListStands, usePluginPageList } from "./PluginPageList";
import { DEFAULT_PINNED_EXTENSION_SURFACE_IDS } from "@/ui/features/projects/usePinnedExtensions";
import { setPageInRail, useLeftRail } from "@/ui/features/left-rail/leftRailPreferences";
import { MOST_PAGES } from "@/ui/features/left-rail/railPages";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePage } from "@/lib/phoneHistory";
import { PhoneRow, PhoneSign } from "@/ui/design/patterns/phone";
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
  const { plugins, loaded, error, busy, decide, setEnabled, retry } = usePlugins();
  const { tab, review, plugin: chosen, part: partId, item } = usePluginAccessState();
  const part = PLUGIN_PARTS.find(({ id }) => id === partId);
  const added = usePublishedPagePart();
  const shown = review ? review.pair.consumerId : chosen;
  const plugin = plugins.find((item) => item.id === shown);
  const page = useRef<HTMLDivElement>(null);
  const place = `${tab}/${plugin?.id ?? ""}/${partId}/${added && !added.keepsPlace ? added.here : ""}`;
  useEffect(() => { page.current?.scrollTo?.({ top: 0 }); }, [place]);
  const asking = plugins.flatMap((item) => item.asks.filter((asked) => waitingIn(asked).length).map((asked) => ({ item, asked })));
  const list = usePluginPageList({ sees: "page" });
  const listStands = usePluginListStands();
  const phone = usePhoneLayout();
  usePhonePage("plugins", phone ? JSON.stringify([tab, shown ?? null, partId ?? null]) : null, (key) => {
    const [toTab, toPlugin, toPart] = JSON.parse(key) as [string, string | null, PluginsPagePart | null];
    if (toPart) openPluginsPagePart(toPart);
    else if (toPlugin || toTab !== "access") openPluginPage(toPlugin);
    else openPluginAccessArea();
  });
  return (
    <PageFrame list={list} page={page} elsewhere={listStands ? "shown" : "hidden"} here={part ? added?.here || part.label : plugin?.name ?? (tab === "access" ? "What they may do" : "")}>
        <SettingsLookContext.Provider value={LOOK}>
          <div className="lens-set lens-page-col lens-plugin-pages">
            {part ? <PagePartContext.Provider value={publishPagePart}><ExtensionSurface key={`${part.id}/${item ?? ""}`} surfaceId={part.surface} params={{}} updateParams={() => {}} /></PagePartContext.Provider> : <>
            {error ? <p role="alert" data-tone="bad" className="lens-plugin-problem">{error} <RowButton kind="quiet" onClick={retry}>Try again</RowButton></p> : null}
            {plugin ? <OnePlugin key={plugin.id} plugin={plugin} plugins={plugins} loaded={loaded} busy={busy} decide={decide} setEnabled={setEnabled}
              onBack={() => { if (review) onReviewBack(true); openPluginPage(null); }} backLabel={review?.returnOnBack ? "Back" : "Plugins"} askedOf={review?.pair.providerId} />
              : tab === "access" ? <Access plugins={plugins} busy={busy} decide={decide} />
                : <Overview plugins={plugins} asking={asking} busy={busy} decide={decide} setEnabled={setEnabled} />}
            </>}
          </div>
        </SettingsLookContext.Provider>
    </PageFrame>
  );
}

type Decide = ReturnType<typeof usePlugins>["decide"];
type SetEnabled = ReturnType<typeof usePlugins>["setEnabled"];

function Overview({ plugins, asking, busy, decide, setEnabled }: { plugins: readonly PluginEntry[]; asking: readonly { item: PluginEntry; asked: AskedOf }[]; busy: boolean; decide: Decide; setEnabled: SetEnabled }) {
  const open = useOpenPlugin();
  const installed = plugins.filter(p => !isCoreModuleId(p.id) && (!p.package || p.package.installed));
  const available = plugins.filter(p => p.package && !p.package.installed);
  const cards = (plugins: readonly PluginEntry[]) => <ul className="lens-plugin-grid">
        {plugins.map((plugin) => {
          const start = plugin.failed || !plugin.enabled ? undefined : open(plugin.id);
          return (
            <li key={plugin.id}>
              <button type="button" className="lens-plugin-cell" onClick={start ?? (() => openPluginPage(plugin.id))}>
                <Picture kind="thread" name={plugin.id} className="lens-plugin-picture"><LineDrawing card name={pluginWords(plugin.id)?.drawing ?? "active"} /></Picture>
                <span className="lens-plugin-name"><PluginIcon id={plugin.id} /><b>{plugin.name}</b></span>
                <small>{plugin.say}</small>
                {plugin.package && !plugin.package.installed && <small>{pluginWords(plugin.id)?.may.join(" ")}</small>}
              </button>
              <span className="lens-plugin-state">
                <PluginState plugin={plugin} busy={busy} setEnabled={setEnabled} />
                <RowButton kind="icon" aria-label={`Details of ${plugin.name}`} title="Details" onClick={() => openPluginPage(plugin.id)}><Info aria-hidden="true" /></RowButton>
              </span>
            </li>
          );
        })}
      </ul>;
  const rows = (plugins: readonly PluginEntry[]) => plugins.map((plugin) => (
    <PhoneRow key={plugin.id} lead={<PluginIcon id={plugin.id} />} title={plugin.name} line={plugin.say}
      end={<PluginState plugin={plugin} busy={busy} setEnabled={setEnabled} />} onPress={() => openPluginPage(plugin.id)} />
  ));
  const phone = usePhoneLayout();
  return <>
    <PageHead title="Plugins" say="The parts Lens is made of."
      signs={<PhoneSign bare label="What they may do" lit={asking.length > 0} onClick={openPluginAccessArea}><Shield aria-hidden="true" /></PhoneSign>} />
    {asking.map(({ item, asked }) => {
      const words = pluginWords(item.id)?.asks;
      const waiting = waitingIn(asked);
      return (
        <section key={`${item.id}/${asked.id}`} className="lens-plugin-asks" aria-label={`${item.name} asks for ${asked.name}`}>
          <p><PluginIcon id={item.id} />{item.name}</p>
          <h2>{words?.title ?? `May ${item.name} ${asked.id === LENS_ITSELF ? "see which plugins there are" : `work with ${asked.name}`}?`}</h2>
          <p>{words?.say ?? waiting.map((thing) => thing.name).join(", ")}</p>
          <div className="lens-row-actions">
            <RowButton kind="key" disabled={busy} onClick={() => void decide(waiting, "allow")}>Allow</RowButton>
            <RowButton disabled={busy} onClick={() => void decide(waiting, "deny")}>Don’t allow</RowButton>
            <RowButton kind="quiet" onClick={() => openPluginPage(item.id)}>Choose one by one</RowButton>
          </div>
        </section>
      );
    })}
    {phone ? rows(installed)
    : <RowGroup title="Installed" count={installed.length} action={<RowButton kind="quiet" onClick={openPluginAccessArea}><Shield aria-hidden="true" />What they may do</RowButton>}>
      {cards(installed)}
    </RowGroup>}
    {available.length ? <RowGroup title="More plugins" count={available.length}>{phone ? rows(available) : cards(available)}</RowGroup>
      : <RowGroup title="More plugins" say="No more plugins are available right now." />}
  </>;
}

function PackageControls({ item, run, job }: {
  item: NonNullable<PluginEntry["package"]>;
  run: NonNullable<PluginEntry["run"]>;
  job: PluginEntry["job"];
}) {
  const open = useOpenPlugin();
  const { installed, available, name, id } = item;
  const change = (action: Parameters<typeof run>[1]) => void run(item, action, () => {
    const start = open(id);
    if (!start) throw new Error("Installed, but the workspace could not open.");
    start();
  });
  if (job?.progress) return <span role="status">{job.progress}</span>;
  const update = installed && available && available.version.localeCompare(installed.version, "en", { numeric: true }) > 0;
  return <span className="lens-package-controls">
    {job?.error && <small role="alert" data-tone="bad">{job.error}</small>}
    {installed ? <>
      <OnOff label={name + " enabled"} value={installed.enabled} onChange={on => change(on ? "enable" : "disable")} />
      {installed.pending ? <small role="status">Updates next time Lens starts.</small>
        : update && <RowButton onClick={() => change("install")}>Update</RowButton>}
      <RowButton kind="quiet" title="Remove the plugin and keep saved work" onClick={() => change("remove")}>Remove</RowButton>
    </> : available && <>
      <RowButton kind="key" aria-label={"Install " + name} onClick={() => change("install")}>Install</RowButton>
      <small>{(available.size / 1_000_000).toFixed(1)} MB</small>
    </>}
  </span>;
}

function PluginState({ plugin, busy, setEnabled }: { plugin: PluginEntry; busy: boolean; setEnabled: SetEnabled }) {
  if (plugin.package && plugin.run) return <PackageControls item={plugin.package} run={plugin.run} job={plugin.job} />;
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

/** One button for each thing: how it is now, and a press changes it. What nobody decided shows both answers. */
function Things({ things, busy, decide }: { things: readonly Asked[]; busy: boolean; decide: Decide }) {
  return things.map((thing) => (
    <SettingLine key={thing.key} label={thing.name} hint={thing.offered ? thing.says : "This is not there right now."} stacked>
      {thing.state === "pending" && thing.offered ? <>
        <RowButton kind="quiet" disabled={busy} aria-label={`Don’t allow: ${thing.name}`} onClick={() => void decide([thing], "deny")}>Don’t allow</RowButton>
        <RowButton disabled={busy} aria-label={`Allow: ${thing.name}`} onClick={() => void decide([thing], "allow")}>Allow</RowButton>
      </> : <OnOff label={thing.name} words={["Allowed", "Not allowed"]} value={thing.state === "allow"} disabled={busy || (!thing.offered && thing.state !== "allow")}
        onChange={(allowed) => void decide([thing], allowed ? "allow" : "revoke")} />}
    </SettingLine>
  ));
}

function AskedGroup({ title, asked, say, busy, decide }: { title: ReactNode; asked: AskedOf; say?: string; busy: boolean; decide: Decide }) {
  const refused = asked.things.filter((thing) => thing.offered && thing.state !== "allow");
  return (
    <RowGroup title={title} say={say} data-asked-of={asked.id} action={asked.things.length > 1 ? (
      <RowButton kind="quiet" disabled={busy} onClick={() => void (refused.length ? decide(refused, "allow") : decide(asked.things, "revoke"))}>{refused.length ? "Allow all" : "Allow none"}</RowButton>
    ) : undefined}>
      <Things things={asked.things} busy={busy} decide={decide} />
    </RowGroup>
  );
}

function OnePlugin({ plugin, plugins, loaded, busy, decide, setEnabled, onBack, backLabel, askedOf }: {
  plugin: PluginEntry;
  plugins: readonly PluginEntry[];
  loaded: boolean;
  busy: boolean;
  decide: Decide;
  setEnabled: SetEnabled;
  onBack: () => void;
  backLabel: string;
  /** A link asked for what this plugin wants from exactly this one. */
  askedOf?: string;
}) {
  const words = pluginWords(plugin.id);
  const navigation = useNavigation();
  const start = useOpenPlugin()(plugin.id);
  const settings = groupSettingsContributions(useSettingsContributions()).flatMap((group) => group.items).find((page) => page.owner === `plugin:${plugin.id}`);
  const { pages: inRail } = useLeftRail();
  // Projects, the Action Board and Nexus have a place there of their own.
  const places = placesOf(plugin.id);
  const more = places.filter((place) => place !== places.find((item) => item.preferredSlot === "main"));
  const pins = places.map(({ id, label }) => ({ id: `extension:${plugin.id}:${id}`, label })).filter(({ id }) => !DEFAULT_PINNED_EXTENSION_SURFACE_IDS.includes(id));
  const phone = usePhoneLayout();
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (askedOf && loaded) [...(root.current?.querySelectorAll<HTMLElement>("[data-asked-of]") ?? [])].find((group) => group.dataset.askedOf === askedOf)?.scrollIntoView?.({ block: "start" });
  }, [askedOf, loaded]);
  const used = plugins.flatMap((other) => other.asks.filter((asked) => asked.id === plugin.id).map((asked) => ({ other, asked })));
  return (
    <div ref={root}>
      {phone ? <PageHead inner title={plugin.name} say={plugin.say} drawing={words?.drawing}>
        <div className="lens-row-actions">
          <PluginState plugin={plugin} busy={busy} setEnabled={setEnabled} />
          {start && plugin.enabled ? <RowButton kind="key" aria-label={`Open ${plugin.name}`} onClick={start}>Open</RowButton> : null}
        </div>
      </PageHead> : <>
      <Picture kind="backdrop" name="settings" of={plugin.id} className="lens-page-drawing"><LineDrawing name={words?.drawing ?? "active"} className="lens-page-drawing" /></Picture>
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
      </header></>}
      {more.length ? <RowGroup title="Also opens">{more.map((place) => <SettingLine key={place.id} label={place.label}
        onOpen={() => navigation.to({ kind: "extension-surface", extensionId: plugin.id, extensionSurfaceId: place.id, params: {} })} />)}</RowGroup> : null}
      {words ? <RowGroup title="What it does"><Lines lines={words.does} /></RowGroup> : null}
      {plugin.asks.map((asked) => <AskedGroup key={asked.id} title={`With ${asked.name}`} asked={asked} say={words?.asks?.without} busy={busy} decide={decide} />)}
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
        {pins.map(({ id, label }) => {
          const stands = inRail.includes(id), full = !stands && inRail.length >= MOST_PAGES;
          return (
            <SettingLine key={id} label={pins.length > 1 ? `${label} in the left rail` : "In the left rail"} hint={full ? "The rail is full: take one out first." : "Its icon stands there with your other pages."} lead={<Pin />}>
              <OnOff label={`${label} in the left rail`} value={stands} disabled={full} onChange={(on) => setPageInRail(id, on)} />
            </SettingLine>
          );
        })}
        {words ? <SettingLine label="Made by">{plugin.package ? "Egregore, installed separately" : "Egregore, comes with Lens"}</SettingLine> : null}
      </RowGroup>
    </div>
  );
}

const Lines = ({ lines }: { lines: readonly string[] }) => <ul className="lens-plugin-lines">{lines.map((line) => <li key={line}>{line}</li>)}</ul>;

function Access({ plugins, busy, decide }: { plugins: readonly PluginEntry[]; busy: boolean; decide: Decide }) {
  const quiet = plugins.filter((plugin) => !plugin.asks.length && !isCoreModuleId(plugin.id));
  const phone = usePhoneLayout();
  const title = "What plugins may do", say = "What they ask of each other. Nothing happens until you allow it.";
  return <>
    {phone ? <PageHead inner title={title} say={say} /> : <header className="lens-page-head">
      <button type="button" className="lens-row-back" onClick={() => openPluginPage(null)}><ArrowLeft aria-hidden="true" />Plugins</button>
      <h1>{title}</h1>
      <p>{say}</p>
    </header>}
    {plugins.flatMap((plugin) => plugin.asks.map((asked) => (
      <AskedGroup key={`${plugin.id}/${asked.id}`} title={`${plugin.name} with ${asked.name}`} asked={asked} busy={busy} decide={decide} />
    )))}
    <RowGroup title="Nothing to decide">
      {quiet.map((plugin) => <SettingLine key={plugin.id} label={plugin.name} lead={<PluginIcon id={plugin.id} />} onOpen={() => openPluginPage(plugin.id)} />)}
    </RowGroup>
  </>;
}
