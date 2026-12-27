// What a step did, in words that hold for every program: the kind of work, what
// it touched and how it went. Nothing here knows a program or a tool by name.
import type { ToolCallChip } from "@/lib/types";
import { isAbsoluteLocalPath } from "@/files/paths";
import { toolChipKind, type ToolChipKind } from "../rows/tool-call/toolKinds";
import { stringifyResult, stringParam } from "../rows/tool-call/values";

export type StepText = {
  kind: ToolChipKind;
  /** What was done: "Read", "Ran", or the name of the tool itself. */
  verb: string;
  /** The same while it is being done: "Reading". */
  doing: string;
  where: string;
  /** Every file that the step names. */
  files: readonly string[];
  /** Set when `where` is a file. */
  file: string | null;
  /** The file by its full path, so it can be opened. */
  opens: string | null;
  lines: { added: number; removed: number } | null;
  /** How much came back: "212 lines". */
  got: string;
};

const FILE_KEYS = ["path", "file_path", "filePath", "file", "target_path", "notebook_path"];
const COMMAND_KEYS = ["command", "cmd"];
const QUERY_KEYS = ["query", "pattern", "q", "regex", "glob"];
const OTHER_KEYS = ["title", "description", "url", "name", "operation", "action"];
const VERBS: Partial<Record<ToolChipKind, [string, string]>> = {
  shell: ["Ran", "Running"],
  edit: ["Changed", "Changing"],
  read: ["Read", "Reading"],
  search: ["Searched", "Searching"],
  web: ["Opened", "Opening"],
  notes: ["Noted", "Noting"],
};

const known = new WeakMap<ToolCallChip, StepText>();

export function stepText(chip: ToolCallChip): StepText {
  let text = known.get(chip);
  if (!text) known.set(chip, (text = describe(chip)));
  return text;
}

function first(chip: ToolCallChip, keys: readonly string[]): string {
  for (const key of keys) {
    const value = chip.params[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    // A command may come as its words.
    if (Array.isArray(value) && value.length && value.every((word) => typeof word === "string")) return value.join(" ");
  }
  return "";
}

function describe(chip: ToolCallChip): StepText {
  const command = first(chip, COMMAND_KEYS);
  const kind = command ? "shell" : toolChipKind(chip);
  const named = first(chip, FILE_KEYS);
  const lines = changedLines(chip);
  const files = kind === "shell" ? [] : named ? [named] : kind === "edit" ? patchedFiles(chip) : [];
  const file = files.length > 1 ? `${files[0]} and ${files.length - 1} more` : files[0] ?? "";
  const where = kind === "shell"
    ? command || first(chip, OTHER_KEYS)
    : kind === "search"
      ? first(chip, QUERY_KEYS) || file
      : file || first(chip, [...QUERY_KEYS, ...OTHER_KEYS]);
  const [verb, doing] = VERBS[kind] ?? [chip.name, chip.name];
  return {
    kind, verb, doing, lines, files,
    where: where.split("\n", 1)[0]!,
    file: files.length === 1 && where === file ? file : null,
    opens: files.length === 1 && isAbsoluteLocalPath(file) ? file : null,
    got: lines ? "" : amount(chip, kind),
  };
}

function count(text: string): number {
  return text ? text.replace(/\r?\n$/, "").split("\n").length : 0;
}

function amount(chip: ToolCallChip, kind: ToolChipKind): string {
  if (chip.status !== "done" || chip.result == null || (kind !== "read" && kind !== "search")) return "";
  const text = stringifyResult(chip.result);
  if (kind === "read") return plural(count(text), "line");
  const found = text.split("\n").filter((line) => line.trim()).length;
  return plural(found, "line");
}

const PATCH_KEYS = ["patch", "diff", "input", "changes"];
const isPatch = (text: string) => /^(?:\*\*\* |diff --git |--- |@@ )/m.test(text);

function patchOf(chip: ToolCallChip): string {
  return PATCH_KEYS.map((key) => stringParam(chip.params[key])).find(isPatch) ?? "";
}

function patchedFiles(chip: ToolCallChip): string[] {
  return Array.from(patchOf(chip).matchAll(/^(?:\*\*\* (?:Add|Update|Delete) File: |\+\+\+ (?:b\/)?)(.+)$/gm), (match) => match[1]!.trim());
}

/** The two sides of a change, where the step carries both. */
export function changeOf(chip: ToolCallChip): { before: string; after: string } | null {
  const pair = [["old_text", "new_text"], ["old_string", "new_string"], ["oldText", "newText"], ["before", "after"], ["search", "replace"]]
    .find(([, after]) => typeof chip.params[after!] === "string");
  if (!pair || toolChipKind(chip) !== "edit") return null;
  return { before: stringParam(chip.params[pair[0]!]), after: stringParam(chip.params[pair[1]!]) };
}

/** The change as lines, without what stays the same at its start and end. */
export function changeLines(chip: ToolCallChip): { sign: "+" | "-" | " "; text: string }[] | null {
  const patch = patchOf(chip);
  if (patch) {
    return patch.split("\n").map((line) => /^\+(?!\+\+ )/.test(line) ? { sign: "+", text: line.slice(1) }
      : /^-(?!-- )/.test(line) ? { sign: "-", text: line.slice(1) } : { sign: " ", text: line });
  }
  const change = changeOf(chip);
  if (!change) return null;
  const before = change.before ? change.before.split("\n") : [];
  const after = change.after ? change.after.split("\n") : [];
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before.at(-1 - end) === after.at(-1 - end)) end += 1;
  return [
    ...before.slice(start, before.length - end).map((text) => ({ sign: "-" as const, text })),
    ...after.slice(start, after.length - end).map((text) => ({ sign: "+" as const, text })),
  ];
}

function changedLines(chip: ToolCallChip): StepText["lines"] {
  // A stored copy of a chat keeps only how many there were.
  const { lines_added: more, lines_removed: less } = chip.params;
  if (typeof more === "number" && typeof less === "number") return chip.status === "error" ? null : { added: more, removed: less };
  const lines = chip.words || chip.status === "error" ? null : changeLines(chip);
  if (!lines) return null;
  const added = lines.filter((line) => line.sign === "+").length;
  const removed = lines.filter((line) => line.sign === "-").length;
  return added || removed ? { added, removed } : null;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

/** A step that made a picture. A drawing that is changed line by line is a file like others. */
export function madePicture(chip: ToolCallChip): boolean {
  const { kind, files, lines } = stepText(chip);
  return kind === "edit" && !lines && files.length === 1 && /\.(?:png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(files[0]!);
}

/** What the steps came to. `brief` leaves out the looking when something was done. */
export function summarize(calls: readonly ToolCallChip[], brief = false): string {
  const files = { read: new Set<string>(), edit: new Set<string>(), picture: new Set<string>() };
  const words = new Set<string>();
  const n = { shell: 0, search: 0, web: 0, notes: 0, other: 0 };
  for (const call of calls) {
    if (call.words) { words.add(call.words.title); continue; }
    const { kind, files: named } = stepText(call);
    if (kind === "read" || kind === "edit") for (const file of named.length ? named : [call.id]) files[madePicture(call) ? "picture" : kind].add(file);
    else if (kind === "shell" || kind === "search" || kind === "web" || kind === "notes") n[kind] += 1;
    else n.other += 1;
  }
  const looked = [
    files.read.size && `read ${plural(files.read.size, "file")}`,
    n.search && `searched ${n.search === 1 ? "once" : plural(n.search, "time")}`,
    n.web && `opened ${plural(n.web, "page")}`,
  ];
  const did = [
    ...Array.from(words, (title) => title.charAt(0).toLowerCase() + title.slice(1)),
    files.edit.size && `changed ${plural(files.edit.size, "file")}`,
    files.picture.size && `made ${plural(files.picture.size, "picture")}`,
    n.shell && `ran ${plural(n.shell, "command")}`,
    n.notes && `wrote ${plural(n.notes, "note")}`,
    n.other && `used ${plural(n.other, "tool")}`,
  ].filter(Boolean);
  const said = [...(brief && did.length ? [] : looked), ...did].filter(Boolean).join(", ");
  return said.charAt(0).toUpperCase() + said.slice(1);
}

/** Lines added and removed, only when every change among the steps says so. */
export function totalLines(calls: readonly ToolCallChip[]): StepText["lines"] {
  const changes = calls.flatMap((call) => (call.words || call.status !== "done" || stepText(call).kind !== "edit" ? [] : [stepText(call).lines]));
  if (!changes.length || changes.includes(null)) return null;
  return {
    added: changes.reduce((sum, lines) => sum + lines!.added, 0),
    removed: changes.reduce((sum, lines) => sum + lines!.removed, 0),
  };
}
