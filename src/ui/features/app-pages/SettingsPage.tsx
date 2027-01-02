import "./app-pages.css";
import "./settings/nativeSettings.css";
import "./settings/settingsShell.css";
import "./settings/settingsQuiet.css";
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  Archive,
  ChevronDown,
  ChevronRight,
  Clapperboard,
  ClipboardList,
  FileSearch,
  FlaskConical,
  Globe,
  HardDrive,
  KeyRound,
  Layers,
  MessageSquare,
  Network,
  PanelLeft,
  Palette,
  Puzzle,
  Search,
  Tag,
  UserRound,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button, Input, Select } from "@/ui/design/primitives";
import { OperatorFace } from "@/ui/design/primitives/display";
import { useOperatorProfile } from "@/stores/extensions/operatorProfile";
import { ModalDialog } from "@/ui/design/patterns";
import { OneOf, RowTabs, SettingsLookContext } from "@/ui/design/patterns/settingRows";
import { useQuietLayout } from "@/lib/lensTheme";
import { useLayoutPortOptional } from "@/stores/workbench/layout";
import { useListInRail, WindowList } from "@/ui/workbench/wholeScreen";
import { RailPageList } from "./frame/RailPageList";
import { PageFrame } from "./frame/PageFrame";
import { PhonePageList } from "./frame/PhonePageList";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePage } from "@/lib/phoneHistory";
import { PhoneSections } from "@/ui/design/patterns/phone";
import type { PageListProps } from "./frame/PageList";
import { PageHead } from "./frame/PageHead";
import { ExtensionSurface } from "./frame/ExtensionSurface";
import { BundledMark } from "./frame/BundledMark";
import { getRegisteredExtension } from "@/stores/extensions";
import { useProjectsListReader } from "@/stores/extensions/extensionRuntime";
import { getCachedProjectsList, seedProjectsListCache } from "@/stores/projects/projectReadCache";
import { useLensRuntimeOptional } from "@/runtime";
import { useSettings } from "@/stores/workbench/appChrome";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import {
  groupSettingsContributions,
  isIndentedSettingsContribution,
  settingsRailPageFor,
  useSettingsContributions,
  type SettingsContribution,
} from "./settings/settingsContribution";
import {
  nativeSettingsRenderers,
  type NativeSettingsRenderProps,
} from "./settings/nativeSettingsContributions";
import { applySettingsTarget } from "./settings/settingsNavigation";
import { currentSettingsPageId } from "./settings/settingsLinks";
import { openPluginAccessArea } from "./plugin-access/pluginAccessStore";
import { LEGACY_PLUGINS_SETTINGS_PAGE, showPluginsPage } from "./plugin-access/pluginsPageView";
import { inPlainWords, settingsPageWords, settingsPlace } from "./settings/settingsWords";
import { searchSettings, type SettingsSearchEntry } from "./settings/settingsSearch";
import {
  clearSettingsFocus,
  rememberedSettingsSection,
  rememberSettingsSection,
  setSettingsProjectId,
  showSettingsList,
  useSettingsShellState,
} from "./settings/settingsShellStore";

const SETTINGS_ICONS = {
  Puzzle,
  Archive,
  FileSearch,
  FlaskConical,
  Globe,
  HardDrive,
  KeyRound,
  MessageSquare,
  Network,
  Palette,
  UserRound,
  "job-roles": Tag,
  // plugin page icons (Projects, Action Board, Video).
  Layers,
  ClipboardList,
  Clapperboard,
} as const;

/** How long a revealed row keeps its highlight. */
const ROW_HIGHLIGHT_MS = 1600;
/** How long to wait for a row that a section has not rendered yet. */
const ROW_WAIT_MS = 1500;

/** Whether the settings wear the quiet look. Everything below follows this one answer. */
const useQuietSettings = useQuietLayout;

/** The registered pages, named the way this look names them. */
function useSettingsPages(): readonly SettingsContribution[] {
  const contributions = useSettingsContributions();
  const quiet = useQuietSettings();
  return useMemo(() => inPlainWords(contributions, quiet), [contributions, quiet]);
}

export function SettingsPage() {
  const [section, setSection] = useSettingsSection();
  const quiet = useQuietSettings();
  if (quiet) return <SettingsContentPane />;

  return (
    <div className="lens-settings-page lens-page-root">
      <SettingsNavigation section={section} setSection={setSection} />

      <main className="lens-settings-main u-min-w-0 u-flex-1 u-scroll-y">
        <SettingsContent section={section} setSection={setSection} />
      </main>
    </div>
  );
}

export function SettingsRailPane() {
  const [section, setSection] = useSettingsSection();

  return (
    <div
      className={cn(
        "lens-settings-page",
        "lens-page-root",
      )}
      style={{ height: "100%" }}
    >
      <SettingsNavigation section={section} setSection={setSection} />
    </div>
  );
}

export function SettingsContentPane() {
  const [section, setSection] = useSettingsSection();
  const content = <SettingsContent section={section} setSection={setSection} />;
  // There the page brings its list along.
  if (useQuietSettings()) return content;
  return (
    <div
      className={cn(
        "lens-settings-page",
        "lens-page-root",
      )}
      style={{ height: "100%" }}
    >
      <main className="lens-settings-main u-min-w-0 u-flex-1 u-scroll-y">
        {content}
      </main>
    </div>
  );
}

function SettingsNavigation({
  section,
  setSection,
}: {
  section: string;
  setSection: (section: string) => void;
}) {
  const closeSettings = useCloseSettingsTab();
  const contributions = useSettingsPages();
  const [finderOpen, setFinderOpen] = useState(false);

  return (
    <aside className="lens-settings-sidebar lens-settings-sidebar-inner">
      <button type="button" className="lens-settings-back" onClick={closeSettings}
        aria-label="Back to app" title="Back to app">
        <span aria-hidden="true" className="lens-settings-brand-mark" />
        Lens
        <ArrowLeft aria-hidden="true" size={16} />
      </button>
      <div className="lens-settings-rail-title">Settings</div>

      <button
        type="button"
        className="lens-settings-finder"
        data-testid="settings-finder"
        onClick={() => setFinderOpen(true)}
      >
        <Search aria-hidden="true" className="lens-settings-finder-icon" />
        <span className="lens-settings-finder-label">Find a setting</span>
        <kbd className="lens-settings-finder-kbd">{paletteShortcutLabel()}</kbd>
      </button>

      <SettingsNavGroups
        contributions={contributions}
        activePageId={section}
        onSelect={setSection}
        testidPrefix="settings-nav"
      />
      <div className="lens-settings-sidebar-footer">
        <span>Egregore Lens · {LENS_VERSION}</span>
      </div>
      {finderOpen ? (
        <SettingsFinder
          contributions={contributions}
          onClose={() => setFinderOpen(false)}
          setSection={setSection}
        />
      ) : null}
    </aside>
  );
}

/** Leaves Settings: its tab closes, and the tab beside it is in front. */
function useCloseSettingsTab(): () => void {
  const { closeSettings } = useSettings();
  const layout = useLayoutPortOptional();
  return () => {
    closeSettings();
    const tab = Object.values(layout?.state.surfaces ?? {}).find((surface) => surface.kind === "settings");
    if (tab) layout?.closeSurface(tab.id);
  };
}

/** The same pages, groups and search for the list and for the bar of a narrow window. */
function usePageList(
  contributions: readonly SettingsContribution[],
  section: string,
  setSection: (section: string) => void,
): PageListProps {
  const closeSettings = useCloseSettingsTab();
  const { snapshot: profileSnapshot } = useOperatorProfile();
  const profileName =
    profileSnapshot.profile?.name ?? profileSnapshot.fallbackName ?? "You";
  const activeId = (settingsRailPageFor(contributions, section) ?? contributions[0])?.id;
  const search = useCallback(
    (query: string) =>
      searchSettings(contributions, query).map((hit) => {
        const page = contributions.find((item) => item.id === hit.contributionId);
        return {
          key: hit.key,
          label: hit.label,
          page: hit.kind === "page" ? undefined : hit.pageLabel,
          icon: page ? settingsNavGraphic(page) : null,
          onOpen: () => void applySettingsTarget({ pageId: hit.pageId, section: hit.section, row: hit.row }, setSection),
        };
      }),
    [contributions, setSection],
  );
  return {
    title: "Settings", back: "Back to Lens", onBack: closeSettings, find: "Find a setting", shortcut: paletteShortcutLabel(),
    foot: `Egregore Lens · ${LENS_VERSION}`,
    groups: groupSettingsContributions(contributions).map((group) => ({
      id: group.id, label: group.label,
      items: group.items.map((page) => {
        const isProfile = page.route.pageId === "profile";
        const trimmedName = profileName.trim();
        const profileSubtitle =
          trimmedName && trimmedName !== "You" ? trimmedName : undefined;
        return {
          id: page.id,
          label: isProfile ? "You" : page.rail.label,
          ...(isProfile
            ? {
                featured: true,
                ...(profileSubtitle ? { subtitle: profileSubtitle } : {}),
              }
            : {}),
          icon: isProfile ? (
            <OperatorFace
              avatar={profileSnapshot.profile?.avatar}
              identityId={profileSnapshot.profile?.id}
              name={profileName}
              size={34}
            />
          ) : (
            settingsNavGraphic(page)
          ),
          current: page.id === activeId,
          indented: isIndentedSettingsContribution(page, contributions),
          testid: `settings-nav-${page.route.pageId}`,
          onOpen: () => { showSettingsList(false); setSection(page.route.pageId); },
        };
      }),
    })),
    search,
  };
}

/** rail body: "Lens" pages, a divider, then "Plugins <count>". */
function SettingsNavGroups({
  contributions,
  activePageId,
  onSelect,
  testidPrefix,
}: {
  contributions: readonly SettingsContribution[];
  activePageId: string;
  onSelect: (pageId: string) => void;
  testidPrefix: string;
}) {
  const groups = groupSettingsContributions(contributions);
  const activeId =
    settingsRailPageFor(contributions, activePageId)?.id ??
    (contributions.some((item) => item.route.pageId === activePageId)
      ? undefined
      : contributions[0]?.id);
  return (
    <nav className="lens-settings-nav" aria-label="Settings pages">
      {groups.map((group) => (
        <div
          key={group.id}
          className="lens-settings-nav-group"
          data-group={group.id}
          data-testid={`${testidPrefix}-group-${group.id}`}
        >
          <div
            className={cn(
              "lens-settings-nav-caption",
              group.id === "plugins" && "lens-settings-nav-caption-plugins",
            )}
          >
            <span>{group.label}</span>
            {group.id === "plugins" ? (
              <span className="lens-settings-nav-count">{group.items.length}</span>
            ) : null}
          </div>
          {group.items.map((contribution) => (
            <SettingsNavItem
              key={contribution.id}
              active={contribution.id === activeId}
              icon={settingsNavGraphic(contribution)}
              label={contribution.rail.label}
              testid={`${testidPrefix}-${contribution.route.pageId}`}
              onClick={() => onSelect(contribution.route.pageId)}
            />
          ))}
        </div>
      ))}
    </nav>
  );
}

const SettingsFinderHit = memo(function SettingsFinderHit({
  hit,
  page,
  onPick,
}: {
  hit: SettingsSearchEntry;
  page: SettingsContribution | undefined;
  onPick: (hit: SettingsSearchEntry) => void;
}) {
  return (
    <button
      type="button"
      role="listitem"
      className="lens-settings-finder-hit"
      data-testid={`settings-finder-hit-${hit.key}`}
      onClick={() => onPick(hit)}
    >
      {page ? settingsNavGraphic(page) : null}
      <span className="lens-settings-finder-hit-text">
        <span>{hit.label}</span>
        {hit.kind !== "page" ? <small>{hit.pageLabel}</small> : null}
      </span>
      <ChevronRight aria-hidden="true" className="lens-settings-finder-hit-chevron" />
    </button>
  );
});

/** "Find a setting": shared search over every page's rows. */
function SettingsFinder({
  contributions,
  onClose,
  setSection,
}: {
  contributions: readonly SettingsContribution[];
  onClose: () => void;
  setSection: (section: string) => void;
}) {
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const hits = useMemo(
    () => searchSettings(contributions, deferredQuery),
    [contributions, deferredQuery],
  );
  const byId = useMemo(
    () => new Map(contributions.map((item) => [item.id, item])),
    [contributions],
  );
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, []);
  const pick = useCallback((hit: SettingsSearchEntry | undefined) => {
    if (!hit) return;
    onClose();
    applySettingsTarget(
      {
        pageId: hit.pageId,
        ...(hit.section ? { section: hit.section } : {}),
        ...(hit.row ? { row: hit.row } : {}),
      },
      setSection,
    );
  }, [onClose, setSection]);
  return (
    <SettingsDialog
      title="Find a setting"
      kind="finder"
      onClose={onClose}
      testid="settings-finder-dialog"
    >
      <Input
        ref={inputRef}
        type="search"
        aria-label="Find a setting"
        placeholder="Search by name or control…"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            // Resolve current hits synchronously so immediate Enter never opens a stale deferred result.
            const currentHits = deferredQuery === query ? hits : searchSettings(contributions, query);
            pick(currentHits[0]);
          }
        }}
      />
      <div className="lens-settings-finder-hits" role="list">
        {hits.length ? (
          hits.map((hit) => (
            <SettingsFinderHit
              key={hit.key}
              hit={hit}
              page={byId.get(hit.contributionId)}
              onPick={pick}
            />
          ))
        ) : (
          <p className="lens-settings-finder-empty">No settings found.</p>
        )}
      </div>
    </SettingsDialog>
  );
}

/** Settings dialogs (finder, phone drawer): portalled so the rail's own
 * layout cannot clip them. The drawer is a bottom sheet on narrow screens. */
function SettingsDialog({
  title,
  kind,
  onClose,
  testid,
  children,
}: {
  title: string;
  kind: "finder" | "drawer";
  onClose: () => void;
  testid: string;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    // The drawer starts on the current page; the finder focuses its input.
    if (kind === "drawer") {
      const panel = panelRef.current;
      const target =
        panel?.querySelector<HTMLElement>('[aria-current="page"]') ??
        panel?.querySelector<HTMLElement>("button");
      target?.focus({ preventScroll: true });
    }
  }, [kind]);
  const dialog = (
    <ModalDialog
      title={title}
      onClose={onClose}
      placement={kind === "finder" ? "top" : "center"}
      overlayClassName="lens-settings-overlay"
      panelClassName={`lens-settings-${kind}-dialog`}
      closeOnOverlayMouseDown
      panelProps={{ "data-testid": testid, ref: panelRef }}
    >
      {children}
    </ModalDialog>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}

function SettingsContent({
  section,
  setSection,
}: {
  section: string;
  setSection: (section: string) => void;
}) {
  const contributions = useSettingsPages();
  const quiet = useQuietSettings();
  const list = usePageList(contributions, section, setSection);
  // The left rail has a half for the open window: then the list stands there and not beside the page.
  const inRail = useListInRail();
  const shell = useSettingsShellState();
  const phone = usePhoneLayout();
  usePhonePage("settings", phone ? (shell.atList ? "" : section) : null, (key) => {
    showSettingsList(!key);
    if (key) setSection(key);
  });
  const navigation = useNavigationOptional();
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;
  const redirectedLegacyPluginsRef = useRef(false);
  // Settings no longer has a Plugins page. A stale request for it
  // opens plugin access in the Plugins marketplace page instead.
  useEffect(() => {
    if (section !== LEGACY_PLUGINS_SETTINGS_PAGE) {
      redirectedLegacyPluginsRef.current = false;
      return;
    }
    if (redirectedLegacyPluginsRef.current) return;
    redirectedLegacyPluginsRef.current = true;
    setSection(contributions[0]?.route.pageId ?? "appearance");
    openPluginAccessArea();
    const currentNavigation = navigationRef.current;
    if (currentNavigation) showPluginsPage((ref) => currentNavigation.to(ref));
  }, [contributions, section, setSection]);
  // a removed page (the global Job roles page) opens its replacement.
  useEffect(() => {
    const current = currentSettingsPageId(section);
    if (current !== section) setSection(current);
  }, [section, setSection]);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const currentPageId = currentSettingsPageId(section);
  const contribution =
    contributions.find((item) => item.route.pageId === currentPageId && !item.route.sectionId) ??
    contributions[0] ??
    null;
  const pageId = contribution?.route.pageId ?? "";
  const componentId = contribution?.render.componentId;
  const Render: ComponentType<NativeSettingsRenderProps> | null =
    componentId && componentId in nativeSettingsRenderers
      ? nativeSettingsRenderers[
          componentId as keyof typeof nativeSettingsRenderers
        ]
      : null;
  const surfaceId = contribution?.render.surfaceId;
  const scoped = contribution?.scope === "project";
  const projectId = scoped ? shell.projectId : null;
  const known = settingsPageWords(pageId), fills = Boolean(known?.fills);
  const plain = quiet || fills;
  const words = plain ? known : undefined;
  const sections = useMemo(() => {
    const all = contribution?.sections ?? [];
    return words?.tabs ? all.filter((item) => words.tabs?.[item.key]) : all;
  }, [contribution, words]);
  const tabbed = Boolean(!fills && sections.length && (contribution?.sectionTabs || words?.tabs));
  const asked = shell.focus?.pageId === pageId ? shell.focus : null;
  const focus = useMemo(() => asked && (plain ? { ...asked, ...settingsPlace(pageId, asked.section, asked.row) } : asked), [asked, plain, pageId]);
  const lastSection = rememberedSettingsSection(pageId, projectId) ??
    (scoped ? rememberedSettingsSection(pageId) : undefined);
  const sectionId =
    focus?.section ??
    (plain ? settingsPlace(pageId, lastSection).section : lastSection) ??
    (tabbed ? sections[0]?.key : undefined);
  const rowId = focus?.row;
  const changeSection = (key: string) => {
    if (!pageId) return;
    rememberSettingsSection(pageId, key, projectId);
  };

  // Reveal the requested row: scroll it into view, highlight it briefly and
  // move focus to its control. The section may mount a frame or two late.
  useEffect(() => {
    if (!focus) return;
    if (focus.section) rememberSettingsSection(focus.pageId, focus.section, projectId);
    const root = contentRef.current;
    if (!focus.row || !root) {
      clearSettingsFocus(focus);
      return;
    }
    const selector = `[data-settings-row="${escapeAttribute(focus.row)}"]`;
    const deadline = Date.now() + ROW_WAIT_MS;
    let frame = 0;
    const tick = () => {
      const row = root.querySelector<HTMLElement>(selector);
      if (row) {
        revealSettingsRow(row);
        clearSettingsFocus(focus);
        return;
      }
      if (Date.now() > deadline) {
        clearSettingsFocus(focus);
        return;
      }
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [focus, projectId]);

  const [inner, setInner] = useState(false);
  // Another page, tab or inner page begins at its top, unless a row in it was asked for.
  const place = `${pageId}/${sectionId ?? ""}/${inner}`;
  const lastPlace = useRef(place);
  useEffect(() => {
    if (lastPlace.current === place) return;
    lastPlace.current = place;
    if (quiet && !rowId) contentRef.current?.closest(".lens-page-main")?.scrollTo?.({ top: 0 });
  }, [place, quiet, rowId]);
  const look = useMemo(() => (quiet ? { rows: words?.rows ?? {}, onInner: setInner } : null), [quiet, words]);
  const body = Render ? (
    <Render
      sectionId={sectionId}
      rowId={rowId}
      focusSeq={focus?.seq}
      onSectionChange={changeSection}
      {...(projectId ? { projectId } : {})}
    />
  ) : surfaceId ? (
    <ExtensionSurface
      surfaceId={surfaceId}
      params={{
        pageId,
        ...(sectionId ? { sectionId } : {}),
        ...(rowId ? { rowId } : {}),
        ...(projectId ? { projectId } : {}),
      }}
      updateParams={(patch) => {
        if (typeof patch.sectionId === "string") changeSection(patch.sectionId);
        if (scoped && typeof patch.projectId === "string") {
          setSettingsProjectId(patch.projectId);
        }
      }}
    />
  ) : null;

  if (phone && shell.atList) return <PhonePageList {...list} />;
  if (look) return (<>
    <WindowList kind="lists" label="Settings"><RailPageList {...list} /></WindowList>
    <PageFrame list={list} fills={fills} elsewhere={inRail ? "shown" : undefined} here={settingsRailPageFor(contributions, pageId)?.rail.label ?? ""}>
      <SettingsLookContext.Provider value={look}>
        <div className={fills ? "lens-set lens-page-fills" : "lens-set lens-page-col"} ref={contentRef} data-inner={inner || undefined}>
          {contribution && !inner && !fills ? (
            <PageHead title={contribution.title} say={contribution.description} drawing={words?.drawing} />
          ) : null}
          {tabbed && !inner ? (
            phone ? <PhoneSections label="Sections" choices={sections.map((item) => ({ id: item.key, label: item.title }))} value={sectionId} onChange={changeSection} />
              : <RowTabs label="Sections" items={sections.map((item) => ({ id: item.key, label: item.title }))} value={sectionId} onChange={changeSection} />
          ) : null}
          {scoped ? <SettingsProjectPicker quiet projectId={shell.projectId} onChange={setSettingsProjectId} /> : null}
          {body}
        </div>
      </SettingsLookContext.Provider>
    </PageFrame>
  </>);
  return (
    <>
      <SettingsCompactNav
        contributions={contributions}
        activeContribution={contribution}
        section={section}
        setSection={setSection}
      />
      {contribution && !fills ? (
        <header className="lens-settings-shell-head" data-native-settings={Render ? componentId : undefined}>
          <h1 className="lens-settings-shell-title">{contribution.title}</h1>
          {contribution.description ? (
            <p className="lens-settings-shell-desc">
              {contribution.description}
            </p>
          ) : null}
          {scoped ? (
            <SettingsProjectPicker
              projectId={shell.projectId}
              onChange={setSettingsProjectId}
            />
          ) : null}
        </header>
      ) : null}
      <div className={fills ? "lens-set lens-page-fills" : "lens-settings-content"} ref={contentRef}>
        {contribution?.sectionTabs && sections.length ? (
          <SettingsSectionTabs
            sections={sections}
            active={sectionId}
            onChange={changeSection}
          />
        ) : null}
        {body}
      </div>
    </>
  );
}

/** section tab bar; a "Section" select replaces it on narrow panes. */
function SettingsSectionTabs({
  sections,
  active,
  onChange,
}: {
  sections: NonNullable<SettingsContribution["sections"]>;
  active: string | undefined;
  onChange: (key: string) => void;
}) {
  return (
    <div className="lens-settings-sections" data-testid="settings-section-tabs">
      <label className="lens-settings-section-select">
        <span>Section</span>
        <span className="lens-settings-select-wrapper lens-settings-shell-select">
          <Select
            aria-label="Section"
            className="lens-settings-select"
            value={active ?? sections[0]?.key}
            onChange={(event) => onChange(event.target.value)}
          >
            {sections.map((item) => (
              <option key={item.key} value={item.key}>
                {item.title}
              </option>
            ))}
          </Select>
          <ChevronDown className="lens-settings-select-caret" aria-hidden="true" />
        </span>
      </label>
      <div className="lens-settings-section-tabs" role="group" aria-label="Sections">
        {sections.map((item) => (
          <button
            key={item.key}
            type="button"
            className="lens-settings-section-tab"
            aria-pressed={item.key === active}
            data-testid={`settings-section-${item.key}`}
            onClick={() => onChange(item.key)}
          >
            {item.title}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Host project context for `scope: "project"` pages. */
function SettingsProjectPicker({
  quiet = false,
  projectId,
  onChange,
}: {
  quiet?: boolean;
  projectId: string | null;
  onChange: (projectId: string) => void;
}) {
  const runtime = useLensRuntimeOptional();
  const readProjects = useProjectsListReader();
  const [projects, setProjects] = useState<
    ReadonlyArray<{ id: string; name: string }> | null
  >(() => getCachedProjectsList(runtime?.projects));
  useEffect(() => {
    if (!readProjects) {
      setProjects([]);
      return;
    }
    let live = true;
    readProjects()
      .then((result) => {
        seedProjectsListCache(runtime?.projects, result.projects);
        if (live) setProjects(result.projects);
      })
      .catch(() => {
        if (live) setProjects((prev) => prev ?? []);
      });
    return () => {
      live = false;
    };
  }, [readProjects, runtime?.projects]);
  const first = projects?.[0]?.id;
  const known = projects?.some((item) => item.id === projectId) ?? false;
  useEffect(() => {
    if (first && !known) onChange(first);
  }, [first, known, onChange]);
  if (quiet) return (
    <div className="lens-settings-of" data-lens-opening-pending={projects ? undefined : ""}>
      <span>Project</span>
      {projects ? (
        <OneOf label="Project" testid="settings-project-picker" value={known && projectId ? projectId : ""} disabled={!projects.length}
          shown={projects.length ? "" : "No projects"} options={projects.map((item) => ({ value: item.id, label: item.name }))} onChange={onChange} />
      ) : null}
    </div>
  );
  return (
    <label className="lens-settings-scope" data-lens-opening-pending={projects ? undefined : ""}>
      <span>Project</span>
      <span className="lens-settings-select-wrapper lens-settings-shell-select">
        <Select
          aria-label="Project"
          className="lens-settings-select"
          data-testid="settings-project-picker"
          value={known && projectId ? projectId : ""}
          disabled={!projects?.length}
          onChange={(event) => onChange(event.target.value)}
        >
          {projects?.length ? (
            projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))
          ) : (
            <option value="">{projects ? "No projects" : "Loading…"}</option>
          )}
        </Select>
        <ChevronDown className="lens-settings-select-caret" aria-hidden="true" />
      </span>
    </label>
  );
}

/** Phone bar: "Settings ▾" opens the rail as a drawer; search on the right. */
function SettingsCompactNav({
  contributions,
  activeContribution,
  section,
  setSection,
}: {
  contributions: readonly SettingsContribution[];
  activeContribution: SettingsContribution | null;
  section: string;
  setSection: (section: string) => void;
}) {
  const closeSettings = useCloseSettingsTab();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [finderOpen, setFinderOpen] = useState(false);

  return (
    <div className="lens-settings-compact-bar">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="lens-settings-compact-switcher"
        data-testid="settings-section-switcher"
        aria-haspopup="dialog"
        aria-label={
          activeContribution
            ? `Settings pages, current: ${activeContribution.rail.label}`
            : "Settings pages"
        }
        onClick={() => setDrawerOpen(true)}
      >
        <PanelLeft className="lens-settings-compact-switcher-icon" aria-hidden="true" />
        <span className="lens-settings-compact-switcher-label">Settings</span>
        <ChevronDown
          className="lens-settings-compact-switcher-caret"
          aria-hidden="true"
        />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="lens-settings-compact-search"
        data-testid="settings-compact-search"
        aria-label="Find a setting"
        onClick={() => setFinderOpen(true)}
      >
        <Search className="lens-settings-compact-search-icon" aria-hidden="true" />
      </Button>
      {drawerOpen ? (
        <SettingsDialog
          title="Settings"
          kind="drawer"
          onClose={() => setDrawerOpen(false)}
          testid="settings-drawer-dialog"
        >
          <div className="lens-settings-drawer" data-testid="settings-drawer">
            <SettingsNavGroups
              contributions={contributions}
              activePageId={section}
              onSelect={(pageId) => {
                setDrawerOpen(false);
                setSection(pageId);
              }}
              testidPrefix="settings-drawer"
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setDrawerOpen(false);
                closeSettings();
              }}
              className="lens-settings-back lens-settings-drawer-back"
              data-testid="settings-compact-back"
            >
              <ArrowLeft className="lens-settings-compact-back-icon" aria-hidden="true" />
              <span>Back to app</span>
            </Button>
          </div>
        </SettingsDialog>
      ) : null}
      {finderOpen ? (
        <SettingsFinder
          contributions={contributions}
          onClose={() => setFinderOpen(false)}
          setSection={setSection}
        />
      ) : null}
    </div>
  );
}

// Injected by Vite from package.json; falls back for non-Vite test runs.
declare const __LENS_VERSION__: string | undefined;
const LENS_VERSION =
  typeof __LENS_VERSION__ === "string" ? __LENS_VERSION__ : "dev";

function paletteShortcutLabel(): string {
  const platform =
    typeof navigator === "undefined" ? "" : navigator.platform || navigator.userAgent;
  return /mac|iphone|ipad/i.test(platform) ? "\u2318 K" : "Ctrl K";
}

function escapeAttribute(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

function revealSettingsRow(row: HTMLElement): void {
  row.scrollIntoView?.({ block: "center" });
  row.setAttribute("data-settings-highlight", "true");
  window.setTimeout(() => row.removeAttribute("data-settings-highlight"), ROW_HIGHLIGHT_MS);
  const control = row.matches("button, input, select, textarea, [tabindex]")
    ? row
    : row.querySelector<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])",
      );
  // After any closing dialog has restored its own focus (Radix does that on a
  // zero-delay timer), move focus to the revealed control.
  window.setTimeout(() => control?.focus({ preventScroll: true }), 0);
}

function useSettingsSection() {
  const settings = useSettings();
  return [settings.section, settings.setSection] as const;
}

function SettingsNavItem({
  active,
  icon,
  label,
  testid,
  onClick,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  testid?: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={onClick}
      data-active={active ? "true" : "false"}
      aria-current={active ? "page" : undefined}
      data-testid={testid}
      className="lens-settings-nav-item"
    >
      {icon}
      <span>{label}</span>
      {active ? (
        <ChevronRight aria-hidden="true" className="lens-settings-nav-current" />
      ) : null}
    </Button>
  );
}

function settingsNavGraphic(contribution: SettingsContribution): ReactNode {
  if (contribution.owner === "plugin:lens.projects" || contribution.owner === "plugin:lens.action-board") {
    return <BundledMark id={contribution.owner.slice("plugin:".length)} />;
  }
  if (contribution.owner === "core" && contribution.rail.icon && contribution.rail.icon in SETTINGS_ICONS) {
    return settingsIcon(contribution.rail.icon);
  }
  if (contribution.rail.icon === "plugin" && contribution.owner.startsWith("plugin:")) {
    const Icon = getRegisteredExtension(contribution.owner.slice("plugin:".length))?.Icon ?? Puzzle;
    return <Icon aria-hidden="true" className="lens-settings-nav-icon" />;
  }
  if (contribution.rail.glyph) {
    return (
      <span aria-hidden="true" className="lens-settings-nav-glyph">
        {contribution.rail.glyph}
      </span>
    );
  }
  return settingsIcon(contribution.rail.icon);
}

function settingsIcon(iconName: string | undefined): ReactNode {
  const Icon =
    iconName && iconName in SETTINGS_ICONS
      ? SETTINGS_ICONS[iconName as keyof typeof SETTINGS_ICONS]
      : Palette;
  return <Icon aria-hidden="true" className="lens-settings-nav-icon" />;
}
