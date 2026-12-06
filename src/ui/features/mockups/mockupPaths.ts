// C47: which files open in the Mock-ups pane when opened from a link (chat, tickets, references).
// The host's rule also accepts a folder holding a .mockup-owner file; that case is reached with
// Files' "Open in Mock-ups", since a link only carries the path.

export function isMockupPath(path: string): boolean {
  if (!/\.html?$/i.test(path)) return false;
  const folders = path.split(/[\\/]/).slice(0, -1);
  return folders.some((name) => name === "mockups" || /.-mockups$/.test(name));
}
