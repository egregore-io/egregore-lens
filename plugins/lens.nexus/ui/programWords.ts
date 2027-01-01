import { hasNonOperatorOriginMarks, hasRecordedOperatorOrigin, type RowOriginMarks } from "./injectedSystemNotice";
import { logInteraction } from "@/lib/interactionLog";

// Presentation only. Never parse as a DOM, execute markup or use a tag to
// identify a person. The caller knows which side of the conversation it has.
const seen = new Set<string>();
const familiar = new Set(["nexus", "nexus-batch", "agent-message", "task-notification", "system-reminder", "pasted_content", "lens:artifact"]);

function encountered(name: string) {
  if (familiar.has(name) || seen.has(name) || seen.size >= 512) return;
  seen.add(name);
  logInteraction("nexus", "chat.unfamiliar_tag", { name });
}

// One forward scan, including for a truncated tag or an unterminated quote.
// In answers only strip block wrappers. Leave autolinks, prose and Markdown
// code alone. Program input may also contain nested tags mid-sentence.
export function programWords(text: string, mode: boolean | "preview" = false): string {
  if (!text.includes("<")) return text;
  const answer = mode === true;
  const wrappers = new Map<string, number>();
  let start = 0, out = "", code = 0, fence = "";
  let line = 0, first = 0;
  const firstWord = () => {
    first = line;
    while (text[first] === " " || text[first] === "\t") first++;
  };
  firstWord();
  const tags = /<\/?([\p{L}_:][\p{L}\p{N}_.:-]*)(?=[\s/>]|$)/uy;
  for (let i = 0; i < text.length;) {
    const c = text[i]!;
    if (c === "\n") { line = ++i; firstWord(); continue; }
    if (mode && (c === "`" || c === "~")) {
      const at = i++;
      while (text[i] === c) i++;
      const length = i - at;
      if (!code && length >= 3 && at === first && first - line <= 3) {
        if (!fence) fence = text.slice(at, i);
        else if (fence[0] === c && length >= fence.length) fence = "";
      } else if (!fence && c === "`") code = code === length ? 0 : code || length;
      continue;
    }
    if (c !== "<" || code || fence) { i++; continue; }
    tags.lastIndex = i;
    const match = tags.exec(text);
    if (!match || match[1]!.endsWith(":") && text[tags.lastIndex] === "/") { i++; continue; }
    const name = match[1]!;
    const closing = text[i + 1] === "/";
    if (mode && (first - line >= 4 || text[line] === "\t")) { i++; continue; }
    if (answer) {
      if (familiar.has(name)) { i = tags.lastIndex; continue; }
      const wrapped = closing ? wrappers.has(name) : wrappers.size > 0;
      if (!wrapped && first !== i) { i = tags.lastIndex; continue; }
    }
    encountered(name.slice(0, 96));
    out += text.slice(start, i);
    i = tags.lastIndex;
    let quote = "";
    while (i < text.length) {
      const ch = text[i]!;
      if (!quote && ch === "<") break;
      if (ch === "\n") {
        if (quote || !/^\s*(?:[\w:.-]+\s*=|\/?>)/.test(text.slice(i, i + 256))) break;
        line = i + 1;
        firstWord();
      }
      i++;
      if (quote) { if (ch === quote) quote = ""; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
    }
    if (answer && text[i - 1] === ">" && text[i - 2] !== "/") {
      const depth = (wrappers.get(name) ?? 0) + (closing ? -1 : 1);
      if (depth > 0) wrappers.set(name, depth);
      else wrappers.delete(name);
    }
    start = i;
  }
  return start ? out + text.slice(start) : text;
}

// Older transcripts sometimes identify neither side. In those, a tag
// mentioned in the middle of a question is not itself a program wrapper.
export function inputWords(text: string, origin: RowOriginMarks & { clientMessageId?: string | null } = {}) {
  if (hasRecordedOperatorOrigin(origin)) return text;
  if (!hasNonOperatorOriginMarks(origin) && !origin.clientMessageId?.startsWith("bus:") &&
      !/^\s*</.test(text) && !text.includes("</")) return text;
  return programWords(text);
}
