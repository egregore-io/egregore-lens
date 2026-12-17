// C47: which files open in the Mock-ups pane when opened from a link (chat, tickets, references).
// routeFileOpen also checks for .mockup-owner through the workspace port.

/** A `<topic>-mockups` folder: one topic's mock-ups and their versions. */
const TOPIC_MOCKUPS = /.-mockups$/;

/** C47 R: a design run's manifest, optionally with an exact deep-link fragment. */
export function isDesignRunPath(path: string): boolean {
  return /(^|[\\/])design-run\.json(#[^\\/]*)?$/.test(path);
}

export function isMockupPath(path: string): boolean {
  if (isDesignRunPath(path)) return true;
  if (!/\.html?$/i.test(path)) return false;
  const folders = path.split(/[\\/]/).slice(0, -1);
  return folders.some((name) => name === "mockups" || TOPIC_MOCKUPS.test(name));
}

/**
 * T-1185: the nearest `<topic>-mockups` folder a file sits in (joined with "/", for comparing), or
 * null. A plain `mockups/` folder holds many topics, so it names none.
 */
export function mockupTopicFolder(path: string): string | null {
  const parts = path.split(/[\\/]/);
  for (let index = parts.length - 2; index >= 0; index -= 1) {
    if (TOPIC_MOCKUPS.test(parts[index]!)) return parts.slice(0, index + 1).join("/");
  }
  return null;
}

/**
 * T-1172: the path a link should open in the Mock-ups pane, or null for Files. A mock-up HTML file
 * opens as itself. A link to a `<topic>-mockups` folder (agents often link the folder) opens that
 * folder's index.html instead of failing as "a folder, not a file". Folders under internal-docs
 * (inside .git) are included: the host serves them from the mock-up folder as its root.
 */
export function mockupEntryPath(path: string): string | null {
  if (isMockupPath(path)) return path;
  const separator = path.includes("\\") && !path.includes("/") ? "\\" : "/";
  const folder = path.replace(/[\\/]+$/, "");
  const name = folder.split(/[\\/]/).pop() ?? "";
  return TOPIC_MOCKUPS.test(name) ? `${folder}${separator}index.html` : null;
}
