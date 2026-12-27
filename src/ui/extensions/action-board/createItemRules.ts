import type { ActionItem } from "./actionBoardModel";

export const itemTypes = ["Feature", "Bug", "Issue", "Idea", "Research", "Other", "Decision"] as const;
export type NewItemType = typeof itemTypes[number];

export function titleProblem(text: string) {
  if (!text.trim()) return "Add a title.";
  if (text.length > 80) return "Keep the title to 80 characters.";
  if (/\b(?:[a-z]{1,8}-\d+|[\da-f]{8}-[\da-f-]{27})\b|#\d+/i.test(text)) return "Put IDs in links, not the title.";
  if (/(?:^|\s)(?:[a-z]:|~|\.{1,2})?[\\/]\S|\S+[\\/]\S+/i.test(text)) return "Put paths in links, not the title.";
  if (/\b(?:backlog|to do|in progress|paused|blocked|in review|fixing|needs oversight|ready for pm|done|cancelled)\b/i.test(text))
    return "Leave status words out of the title.";
  return "";
}

function words(title: string) {
  return new Set(title.replace(/^idea:\s*/i, "").toLowerCase().match(/[\p{L}\p{N}]+/gu));
}

/** Compare only visible titles; no per-item document reads or model calls. */
export function similarTitles(title: string, items: readonly ActionItem[]) {
  const query = words(title);
  if (!query.size) return [];
  return items.filter(item => {
    const tokens = words(item.title);
    let shared = 0;
    for (const token of query) if (tokens.has(token)) shared++;
    return shared / Math.max(query.size, tokens.size) >= 0.75;
  }).slice(0, 3);
}

export const mentionsUI = (text: string) =>
  /\b(?:buttons?|panes?|panels?|chats?|cards?|strips?|icons?|composer|tabs?|screen|toolbar|layout|menus?|dialogs?|dropdowns?|sidebar|drawers?)\b/i.test(text);

export function suggestSplit(body: string, acceptance: string) {
  return acceptance.split("\n").filter(line => line.trim()).length > 5 ||
    /\b(?:several|multiple|two|three|[2-9]\d*|1\d+)\s+(?:lanes|repos|repositories|reviewers|days)\b/i.test(body);
}
