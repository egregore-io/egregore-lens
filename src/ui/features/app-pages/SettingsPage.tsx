import "./app-pages.css";
import "./settings/nativeSettings.css";
import "./settings/settingsShell.css";
import "./settings/settingsQuiet.css";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  Archive,
  Clapperboard,
  ClipboardList,
  FileSearch,
  FlaskConical,
  Globe,
  KeyRound,
  Layers,
  MessageSquare,
  Network,
  Palette,
  Puzzle,
  Tag,
  UserRound,
} from "lucide-react";
import { OperatorFace } from "@/ui/design/primitives/display";
import { useOperatorProfile } from "@/stores/extensions/operatorProfile";
import { OneOf, RowTabs, SettingsLookContext } from "@/ui/design/patterns/settingRows";
import { CompanionContent, useCompanionStands } from "@/ui/workbench/RailCompanion";
import { RailPageList } from "./frame/RailPageList";
import { PageFrame } from "./frame/PageFrame";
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
import { searchSettings } from "./settings/settingsSearch";
import {
  clearSettingsFocus,
  rememberedSettingsSection,
  rememberSettingsSection,
  setSettingsProjectId,
  useSettingsShellState,
} from "./settings/settingsShellStore";

const SETTINGS_ICONS = {
  Puzzle,
  Archive,
  FileSearch,
  FlaskConical,
  Globe,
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

/** The registered pages, in plain words. */
function useSettingsPages(): readonly SettingsContribution[] {
  const contributions = useSettingsContributions();
  return useMemo(() => inPlainWords(contributions), [contributions]);
}

/** The same pages, groups and search for the list and for the bar of a narrow window. */
function usePageList(
  contributions: readonly SettingsContribution[],
  section: string,
  setSection: (section: string) => void,
): PageListProps {
  const { closeSettings } = useSettings();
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
          onOpen: () => setSection(page.route.pageId),
        };
      }),
    })),
    search,
  };
}

export function SettingsPage() {
  const [section, setSection] = useSettingsSection();
  const contributions = useSettingsPages();
  const list = usePageList(contributions, section, setSection);
  // The left rail has a half for the open window: then the list stands there and not beside the page.
  const inRail = useCompanionStands();
  const shell = useSettingsShellState();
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
  const words = settingsPageWords(pageId);
  const sections = useMemo(() => {
    const all = contribution?.sections ?? [];
    return words?.tabs ? all.filter((item) => words.tabs?.[item.key]) : all;
  }, [contribution, words]);
  const tabbed = Boolean(sections.length && (contribution?.sectionTabs || words?.tabs));
  const asked = shell.focus?.pageId === pageId ? shell.focus : null;
  const focus = useMemo(() => asked && { ...asked, ...settingsPlace(pageId, asked.section, asked.row) }, [asked, pageId]);
  const lastSection = rememberedSettingsSection(pageId, projectId) ??
    (scoped ? rememberedSettingsSection(pageId) : undefined);
  const sectionId =
    focus?.section ??
    settingsPlace(pageId, lastSection).section ??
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
    if (!rowId) contentRef.current?.closest(".lens-page-main")?.scrollTo?.({ top: 0 });
  }, [place, rowId]);
  const look = useMemo(() => ({ rows: words?.rows ?? {}, onInner: setInner }), [words]);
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

  return (<>
    <CompanionContent kind="lists"><RailPageList {...list} /></CompanionContent>
    <PageFrame list={list} elsewhere={inRail ? "shown" : undefined} here={settingsRailPageFor(contributions, pageId)?.rail.label ?? ""}>
      <SettingsLookContext.Provider value={look}>
        <div className="lens-set lens-page-col" ref={contentRef} data-inner={inner || undefined}>
          {contribution && !inner ? (
            <PageHead title={contribution.title} say={contribution.description} drawing={words?.drawing} />
          ) : null}
          {tabbed && !inner ? (
            <RowTabs label="Sections" items={sections.map((item) => ({ id: item.key, label: item.title }))} value={sectionId} onChange={changeSection} />
          ) : null}
          {scoped ? <SettingsProjectPicker projectId={shell.projectId} onChange={setSettingsProjectId} /> : null}
          {body}
        </div>
      </SettingsLookContext.Provider>
    </PageFrame>
  </>);
}

/** Host project context for `scope: "project"` pages. */
function SettingsProjectPicker({
  projectId,
  onChange,
}: {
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
  return (
    <div className="lens-settings-of" data-lens-opening-pending={projects ? undefined : ""}>
      <span>Project</span>
      {projects ? (
        <OneOf label="Project" testid="settings-project-picker" value={known && projectId ? projectId : ""} disabled={!projects.length}
          shown={projects.length ? "" : "No projects"} options={projects.map((item) => ({ value: item.id, label: item.name }))} onChange={onChange} />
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
