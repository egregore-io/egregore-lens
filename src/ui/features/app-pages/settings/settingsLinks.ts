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
export type SettingsTarget = Readonly<{
  pageId: string;
  section?: string;
  row?: string;
  projectId?: string;
}>;

export const SETTINGS_LINK_PREFIX = "lens://settings/";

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
