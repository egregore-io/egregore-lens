import type { StorageEntry } from "@/runtime/storage";

export const categories = {
  recording: ["Chats in Lens", "Recorded in PACT. This is what you read and search.", "yours"],
  harness: ["Chats of the agents", "Agent programs use these copies to continue chats.", "yours"],
  files: ["Files in chats", "Pictures, videos and documents that were sent.", "yours"],
  search: ["Chat search", "Indexes used to find old chats.", "ours"],
  browser: ["Browser", "Site data from the browser inside Lens.", "yours"],
  projects: ["Projects", "Tickets, pages and mock-ups.", "yours"],
  plugin: ["Plugins", "What plugins store for themselves.", "ours"],
  cache: ["Caches", "Lens makes these again when it needs them.", "go"],
  logs: ["Logs", "What Lens and Nexus did.", "ours"],
  versions: ["Installed versions", "Current and previous versions kept for rollback.", "ours"],
  backups: ["Backups", "Saved copies of local data.", "yours"],
  downloads: ["Downloads", "Updates downloaded by Lens.", "ours"],
  other: ["Other", "Other local data.", "ours"],
} as const;
export type Item = {
  id: string; name: string; group: string; note: string; size: number | null;
  partial?: boolean; children?: Item[]; status?: string;
};
export function formatBytes(value: number | null) {
  if (value == null) return "Unknown";
  const i = Math.min(4, Math.max(0, Math.floor(Math.log10(value || 1) / 3)));
  const size = value / 1000 ** i;
  return size.toFixed(i && size < 10 ? 1 : 0) + " " + ["B", "KB", "MB", "GB", "TB"][i];
}
export function total(items: Item[]) {
  const measured = items.filter(item => item.size !== null);
  return measured.length ? measured.reduce((sum, item) => sum + (item.size ?? 0), 0) : null;
}
const sort = (a: Item, b: Item) => (b.size ?? -1) - (a.size ?? -1);
function branch(id: string, name: string, group: string, note: string, children: Item[]): Item {
  return { id, name, group, note, size: total(children), children: children.sort(sort),
    partial: children.some(c => c.partial || c.size == null) };
}
export function tree(entries: StorageEntry[]): Item[] {
  const parts: Item[] = [];
  for (const [kind, [name, note, group]] of Object.entries(categories)) {
    const rows = entries.filter(e => e.kind === kind);
    if (!rows.length) continue;
    const items: Item[] = [], former: Item[] = [];
    const histories = new Map<string, Item[]>();
    const formerHistories = new Map<string, Item[]>();
    for (const e of rows) {
      const detail = [e.files == null ? null : e.files + (e.files === 1 ? " file" : " files"),
        e.modifiedAt ? new Date(e.modifiedAt).toLocaleString() : null].filter(Boolean).join(" · ");
      const children = e.details?.map(file => ({ id: file.key, name: file.label, group, size: file.bytes,
        note: file.modifiedAt ? new Date(file.modifiedAt).toLocaleString() : "File details unavailable" })).sort(sort);
      if (kind === "harness" && e.owner && e.files === 1) {
        const target = e.former ? formerHistories : histories;
        const files = target.get(e.label) ?? [];
        files.push({id:e.key, group, size:e.bytes, note: detail,
          name: e.modifiedAt ? new Date(e.modifiedAt).toLocaleString() : e.label });
        target.set(e.label, files);
        continue;
      }
      (e.former ? former : items).push({ id: e.key, children, name: ["recording","search"].includes(kind) && (e.label === e.owner || e.label.startsWith("nexus_"))
        ? (e.former ? "Former agent" : "Agent") : e.label, size: e.bytes, note: detail, group,
        status: e.inUse ? "Running" : kind === "versions" || kind === "projects" ? "Kept" : undefined });
    }
    for (const [label, files] of histories) {
      items.push(branch("history:" + label, label, group, "Files by last change", files));
    }
    for (const [label, files] of formerHistories) {
      former.push(branch("former-history:" + label, label, group, "Files by last change", files));
    }
    if (former.length) items.push(branch(kind + "-former", "Former agents", group, "No longer in your list", former));
    parts.push(branch(kind, name, group, note, items));
  }
  return parts.sort(sort);
}

// Lay out a row along the short side while adding a plate improves its worst aspect ratio.
export function plates(items: Item[], width: number, height: number) {
  if (width <= 0 || height <= 0) return [];
  const all = items.filter(item => item.size && item.size > 0);
  const room = width < 500 ? 6 : 9;
  const rest = all.length > room ? all.splice(room - 1) : [];
  if (rest.length) all.push(branch("more", rest.length + " more", "ours", "", rest));
  const floor = (total(all) ?? 0) * (width < 500 ? .065 : .025) * (all.length < 4 ? 4 : all.length < 6 ? 2 : 1);
  const weights = all.map(item => Math.max(item.size ?? 0, floor));
  const scale = width * height / (weights.reduce((a,b) => a + b, 0) || 1);
  const pending = all.map((item, i) => ({ item, area: weights[i] * scale }));
  const worst = (row: typeof pending, side: number) => {
    const ratio = row.reduce((s, n) => s + n.area, 0) ** 2 / side ** 2;
    return Math.max(...row.map(({ area }) => Math.max(area / ratio, ratio / area)));
  };
  let x = 0, y = 0;
  const out = [];
  while (pending.length) {
    const vertical = width - x < height - y;
    const side = Math.min(width - x, height - y);
    const row = pending.splice(0, 1);
    while (pending.length && worst([...row, pending[0]], side) <= worst(row, side)) row.push(...pending.splice(0, 1));
    const deep = row.reduce((s,n) => s + n.area, 0) / side;
    let offset = 0;
    for (const { item, area } of row) {
      const length = area / deep;
      out.push({ item, left: vertical ? x + offset : x, top: vertical ? y : y + offset,
        width: vertical ? length : deep, height: vertical ? deep : length });
      offset += length;
    }
    if (vertical) y += deep; else x += deep;
  }
  return out;
}
