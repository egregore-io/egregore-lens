/**
 * C15 addendum: Settings deep links.
 *
 *   lens://settings/<page>[/<section>[/<row>]][?project=<projectId>]
 *
 * `<page>` is the contribution's `route.pageId` (e.g. "appearance" or
 * "plugin:lens.projects:preferences"); `<section>` a declared section key;
 * `<row>` a declared row id. Any code can call `openSettingsLink(...)`; the
 * mounted workbench binds the opener (SettingsLinkBridge).
 */
import {
  JOB_ROLES_SECTION,
  LEGACY_JOB_ROLES_PAGE,
  LEGACY_JOB_ROLES_ROWS,
  PROJECT_JOB_ROLES_PAGE,
} from "./jobRolesSettingsIds";

export type SettingsTarget = Readonly<{
  pageId: string;
  section?: string;
  row?: string;
  projectId?: string;
}>;

export const SETTINGS_LINK_PREFIX = "lens://settings/";

/**
 * Pages that moved. A link, palette entry or `setSection` call naming the old
 * page lands on the new one; old row ids map to their new ids. A project-scoped
 * target keeps the current (last) project unless the link names one.
 */
const LEGACY_SETTINGS_PAGES: Readonly<
  Record<string, Readonly<{ pageId: string; section?: string; rows?: Readonly<Record<string, string>> }>>
> = {
  [LEGACY_JOB_ROLES_PAGE]: {
    pageId: PROJECT_JOB_ROLES_PAGE,
    section: JOB_ROLES_SECTION,
    rows: LEGACY_JOB_ROLES_ROWS,
  },
};

/** The page a (possibly removed) page id now lives at. */
export function currentSettingsPageId(pageId: string): string {
  return LEGACY_SETTINGS_PAGES[pageId]?.pageId ?? pageId;
}

/** Rewrite a target that names a removed page to its replacement. */
export function redirectLegacySettingsTarget(target: SettingsTarget): SettingsTarget {
  const legacy = LEGACY_SETTINGS_PAGES[target.pageId];
  if (!legacy) return target;
  const row = target.row ? legacy.rows?.[target.row] : undefined;
  const section = target.section && legacy.section ? legacy.section : undefined;
  return {
    pageId: legacy.pageId,
    ...(section ? { section } : {}),
    ...(row ? { row } : {}),
    ...(target.projectId ? { projectId: target.projectId } : {}),
  };
}

function encodeSegment(value: string): string {
  // Keep plugin page ids readable: ":" and "." are legal in a path segment.
  return encodeURIComponent(value).replace(/%3A/gi, ":");
}

export function formatSettingsLink(target: SettingsTarget): string {
  const parts = [target.pageId];
  if (target.section) {
    parts.push(target.section);
    if (target.row) parts.push(target.row);
  }
  const path = parts.map(encodeSegment).join("/");
  const query = target.projectId
    ? `?project=${encodeURIComponent(target.projectId)}`
    : "";
  return `${SETTINGS_LINK_PREFIX}${path}${query}`;
}

export function parseSettingsLink(uri: string): SettingsTarget | null {
  const trimmed = uri.trim();
  if (!trimmed.toLowerCase().startsWith(SETTINGS_LINK_PREFIX)) return null;
  const rest = trimmed.slice(SETTINGS_LINK_PREFIX.length);
  const [pathPart, queryPart = ""] = rest.split("?", 2);
  let segments: string[];
  try {
    segments = (pathPart ?? "")
      .split("/")
      .filter((segment) => segment !== "")
      .map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
  const [pageId, section, row, ...extra] = segments;
  if (!pageId || extra.length) return null;
  const projectId = new URLSearchParams(queryPart).get("project") ?? undefined;
  return {
    pageId,
    ...(section ? { section } : {}),
    ...(section && row ? { row } : {}),
    ...(projectId ? { projectId } : {}),
  };
}

export function isSettingsLink(uri: string): boolean {
  return parseSettingsLink(uri) !== null;
}

type SettingsOpener = (target: SettingsTarget) => boolean;

let opener: SettingsOpener | null = null;

/** Bound once by the mounted workbench; returns the unbind function. */
export function bindSettingsLinkOpener(next: SettingsOpener): () => void {
  opener = next;
  return () => {
    if (opener === next) opener = null;
  };
}

/**
 * Open Settings at a page, section and row. Accepts a `lens://settings/...`
 * link or a target object. Returns false when the link does not parse, the
 * page is not registered, or no workbench is mounted.
 */
export function openSettingsLink(link: string | SettingsTarget): boolean {
  const target = typeof link === "string" ? parseSettingsLink(link) : link;
  if (!target || !opener) return false;
  return opener(target);
}
