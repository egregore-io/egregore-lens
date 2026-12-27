import { useEffect, useRef } from "react";
import type { PaletteItem, PaletteItemSource } from "@/ports/palette";
import { registerPaletteItemSource } from "@/stores/palette";
import { useSettings } from "@/stores/workbench/appChrome";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import {
  getSettingsContributionByPageId,
  listSettingsContributions,
  subscribeSettingsContributions,
  type SettingsContribution,
} from "./settingsContribution";
import {
  bindSettingsLinkOpener,
  openSettingsLink,
  redirectLegacySettingsTarget,
  type SettingsTarget,
} from "./settingsLinks";
import { settingsSearchEntries } from "./settingsSearch";
import { settingsPageWords } from "./settingsWords";
import { openPluginAccessArea } from "../plugin-access/pluginAccessStore";
import { LEGACY_PLUGINS_SETTINGS_PAGE, showPluginsPage } from "../plugin-access/pluginsPageView";
import {
  rememberSettingsSection,
  requestSettingsFocus,
  setSettingsProjectId,
} from "./settingsShellStore";

export type ResolvedSettingsTarget = Readonly<{
  contribution: SettingsContribution;
  pageId: string;
  section?: string;
  row?: string;
  projectId?: string;
}>;

/** Validate a target against the registry: unknown sections/rows are dropped
 * and a row with no section takes its declared section. A removed page
 * resolves to the page that replaced it. */
export function resolveSettingsTarget(
  link: SettingsTarget,
): ResolvedSettingsTarget | null {
  const target = redirectLegacySettingsTarget(link);
  const contribution = getSettingsContributionByPageId(target.pageId);
  if (!contribution) return null;
  const row = target.row
    ? [...(contribution.rows ?? []), ...(settingsPageWords(contribution.route.pageId)?.more ?? [])].find((item) => item.id === target.row)
    : undefined;
  const sectionKeys = new Set((contribution.sections ?? []).map((item) => item.key));
  const section =
    target.section && sectionKeys.has(target.section)
      ? target.section
      : row?.section;
  // A project-scoped page may declare rows per project (Job roles lists the
  // picked project's roles), and a link can name a project whose rows are not
  // loaded yet. Keep such a row; the reveal gives up quietly if it never shows.
  const projectRow =
    !row && target.row && section && target.projectId && contribution.scope === "project"
      ? target.row
      : undefined;
  return {
    contribution,
    pageId: contribution.route.pageId,
    ...(section ? { section } : {}),
    ...(row && (!section || row.section === section) ? { row: row.id } : {}),
    ...(projectRow ? { row: projectRow } : {}),
    ...(target.projectId ? { projectId: target.projectId } : {}),
  };
}

/**
 * Select the page, remember the section, pick the project and queue a
 * reveal of the row. Navigation into the Settings view is the caller's job.
 */
export function applySettingsTarget(
  target: SettingsTarget,
  setPage: (pageId: string) => void,
): boolean {
  // Pick the project first: a project-scoped page may declare rows per
  // project (Job roles lists that project's roles).
  if (target.projectId && getSettingsContributionByPageId(
    redirectLegacySettingsTarget(target).pageId,
  )?.scope === "project") {
    setSettingsProjectId(target.projectId);
  }
  const resolved = resolveSettingsTarget(target);
  if (!resolved) return false;
  setPage(resolved.pageId);
  if (resolved.projectId) setSettingsProjectId(resolved.projectId);
  if (resolved.section && resolved.contribution.scope !== "project") {
    rememberSettingsSection(resolved.pageId, resolved.section);
  }
  requestSettingsFocus({
    pageId: resolved.pageId,
    ...(resolved.section ? { section: resolved.section } : {}),
    ...(resolved.row ? { row: resolved.row } : {}),
  });
  return true;
}

let paletteRowsFor: readonly SettingsContribution[] | null = null;
let paletteRows: readonly PaletteItem[] = [];

/** "Settings: <row>" items for the Ctrl/⌘K command palette. */
export const settingsPaletteSource: PaletteItemSource = {
  getSnapshot() {
    const contributions = listSettingsContributions();
    if (contributions === paletteRowsFor) return paletteRows;
    paletteRowsFor = contributions;
    paletteRows = settingsSearchEntries(contributions)
      .filter((entry) => entry.kind === "row")
      .map(
        (entry): PaletteItem => ({
          id: `row:${entry.key}`,
          kind: "command",
          label: `Settings: ${entry.label}`,
          hint: entry.pageLabel,
          keywords: [
            entry.label,
            entry.pageLabel,
            ...(entry.sectionTitle ? [entry.sectionTitle] : []),
            ...entry.keywords,
          ],
          searchOnly: true,
          run: () => {
            openSettingsLink({
              pageId: entry.pageId,
              ...(entry.section ? { section: entry.section } : {}),
              ...(entry.row ? { row: entry.row } : {}),
            });
          },
        }),
      );
    return paletteRows;
  },
  subscribe: subscribeSettingsContributions,
};

/**
 * Mounted once inside the workbench providers. Binds `openSettingsLink` to
 * this shell and registers the Settings rows with the command palette.
 */
export function SettingsLinkBridge() {
  const { setSection } = useSettings();
  const navigation = useNavigation();
  const target = useRef({ setSection, navigation });
  useEffect(() => {
    target.current = { setSection, navigation };
  }, [setSection, navigation]);
  useEffect(
    () =>
      bindSettingsLinkOpener((next) => {
        // plugin access left Settings; old Plugins links open it in the Plugins page.
        if (next.pageId === LEGACY_PLUGINS_SETTINGS_PAGE) {
          openPluginAccessArea();
          showPluginsPage((ref) => target.current.navigation.to(ref));
          return true;
        }
        const ok = applySettingsTarget(next, target.current.setSection);
        if (ok) {
          target.current.navigation.to({
            kind: "takeover",
            viewDefId: "settings",
            params: {},
          });
        }
        return ok;
      }),
    [],
  );
  useEffect(() => registerPaletteItemSource("lens.settings", settingsPaletteSource), []);
  return null;
}
