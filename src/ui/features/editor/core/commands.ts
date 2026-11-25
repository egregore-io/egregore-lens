import type { EditorState, TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { indentMore, indentLess, redo, selectAll, undo } from "@codemirror/commands";
import { findNext, findPrevious, openSearchPanel } from "@codemirror/search";
import { serializeRange } from "./serialize";
import {
  EDITOR_LIMITS,
  type EditorCommandId,
  type EditorLanguage,
  type EditorTextCommand,
  type RunCommandResult,
} from "./types";

export const CORE_COMMAND_IDS: ReadonlySet<string> = new Set<EditorCommandId>([
  "edit.undo",
  "edit.redo",
  "edit.selectAll",
  "edit.indent",
  "edit.dedent",
  "search.open",
  "search.next",
  "search.previous",
  "search.replace",
  "md.bold",
  "md.italic",
  "md.strike",
  "md.code",
  "md.heading.1",
  "md.heading.2",
  "md.heading.3",
  "md.heading.4",
  "md.heading.5",
  "md.heading.6",
  "md.quote",
  "md.bulletList",
  "md.orderedList",
]);

function codePointLength(value: string): number {
  let count = 0;
  for (const _cp of value) count += 1;
  return count;
}

export function validateTextCommands(
  rawCommands: readonly EditorTextCommand[] | undefined,
  reportOnce: (key: string, message: string) => void = () => {},
): readonly EditorTextCommand[] {
  if (!Array.isArray(rawCommands) || rawCommands.length === 0) return [];
  const accepted: EditorTextCommand[] = [];
  const seen = new Set<string>();

  for (const cmd of rawCommands) {
    if (accepted.length >= EDITOR_LIMITS.textCommands) {
      reportOnce(
        "textCommands:limit",
        `Ignoring textCommands beyond limit (${EDITOR_LIMITS.textCommands}).`,
      );
      break;
    }
    if (
      !cmd ||
      typeof cmd !== "object" ||
      typeof cmd.id !== "string" ||
      !EDITOR_LIMITS.markLayerName.test(cmd.id)
    ) {
      reportOnce("textCommands:invalid-id", "Ignoring textCommand with invalid id.");
      continue;
    }
    if (CORE_COMMAND_IDS.has(cmd.id) || seen.has(cmd.id)) {
      reportOnce(
        `textCommands:collision:${cmd.id}`,
        `Refused textCommand "${cmd.id}" (collides with core or earlier declaration).`,
      );
      continue;
    }

    if (cmd.kind === "wrap") {
      if (
        typeof cmd.open !== "string" ||
        codePointLength(cmd.open) < 1 ||
        codePointLength(cmd.open) > EDITOR_LIMITS.textCommandUnits ||
        (cmd.close !== undefined &&
          (typeof cmd.close !== "string" ||
            codePointLength(cmd.close) > EDITOR_LIMITS.textCommandUnits))
      ) {
        reportOnce(`textCommands:bad-wrap:${cmd.id}`, `Invalid wrap textCommand "${cmd.id}".`);
        continue;
      }
      seen.add(cmd.id);
      accepted.push(
        Object.freeze({
          id: cmd.id,
          kind: "wrap",
          open: cmd.open,
          ...(cmd.close !== undefined ? { close: cmd.close } : {}),
        }),
      );
    } else if (cmd.kind === "linePrefix") {
      if (
        typeof cmd.prefix !== "string" ||
        codePointLength(cmd.prefix) < 1 ||
        codePointLength(cmd.prefix) > EDITOR_LIMITS.textCommandUnits
      ) {
        reportOnce(
          `textCommands:bad-prefix:${cmd.id}`,
          `Invalid linePrefix textCommand "${cmd.id}".`,
        );
        continue;
      }
      seen.add(cmd.id);
      accepted.push(Object.freeze({ id: cmd.id, kind: "linePrefix", prefix: cmd.prefix }));
    } else if (cmd.kind === "stripInline") {
      if (
        !Array.isArray(cmd.markers) ||
        cmd.markers.length < 1 ||
        cmd.markers.length > EDITOR_LIMITS.stripInlineMarkers ||
        cmd.markers.some(
          (m: unknown) =>
            typeof m !== "string" ||
            codePointLength(m) < 1 ||
            codePointLength(m) > EDITOR_LIMITS.textCommandUnits,
        )
      ) {
        reportOnce(
          `textCommands:bad-strip:${cmd.id}`,
          `Invalid stripInline textCommand "${cmd.id}".`,
        );
        continue;
      }
      seen.add(cmd.id);
      accepted.push(
        Object.freeze({
          id: cmd.id,
          kind: "stripInline",
          markers: Object.freeze([...cmd.markers]),
        }),
      );
    } else {
      reportOnce("textCommands:unknown-kind", "Ignoring textCommand with unknown kind.");
    }
  }

  return Object.freeze(accepted);
}

export type CommandHost = Readonly<{
  isAlive(): boolean;
  isReadOnly(): boolean;
  language: EditorLanguage;
  currentState(): EditorState;
  currentView(): EditorView | null;
  searchEnabled(): boolean;
  getTextCommands(): readonly EditorTextCommand[];
  dispatch(spec: TransactionSpec): void;
}>;

function applyWrap(host: CommandHost, open: string, close: string): RunCommandResult {
  if (host.isReadOnly()) return "not-applicable";
  const st = host.currentState();
  const sel = st.selection.main;
  const selected = serializeRange(st, { from: sel.from, to: sel.to });
  const next = `${open}${selected}${close}`;
  if (next === selected) return "not-applicable";
  host.dispatch({
    changes: { from: sel.from, to: sel.to, insert: next },
    selection: {
      anchor: sel.from + open.length,
      head: sel.from + open.length + selected.length,
    },
    userEvent: "input.format",
  });
  return "ran";
}

function applyLinePrefix(host: CommandHost, prefix: string): RunCommandResult {
  if (host.isReadOnly()) return "not-applicable";
  const st = host.currentState();
  const sel = st.selection.main;
  const startLine = st.doc.lineAt(sel.from).number;
  const endLine = st.doc.lineAt(sel.to).number;
  const changes: { from: number; to: number; insert: string }[] = [];
  for (let n = startLine; n <= endLine; n += 1) {
    const line = st.doc.line(n);
    changes.push({ from: line.from, to: line.from, insert: prefix });
  }
  if (changes.length === 0) return "not-applicable";
  host.dispatch({ changes, userEvent: "input.format" });
  return "ran";
}

function applyStripInline(host: CommandHost, markers: readonly string[]): RunCommandResult {
  if (host.isReadOnly()) return "not-applicable";
  const st = host.currentState();
  const sel = st.selection.main;
  const selected = serializeRange(st, { from: sel.from, to: sel.to });
  let next = selected;
  for (const marker of markers) {
    if (next.startsWith(marker) && next.endsWith(marker) && next.length >= marker.length * 2) {
      next = next.slice(marker.length, next.length - marker.length);
    }
  }
  if (next === selected) return "not-applicable";
  host.dispatch({
    changes: { from: sel.from, to: sel.to, insert: next },
    selection: { anchor: sel.from, head: sel.from + next.length },
    userEvent: "input.format",
  });
  return "ran";
}

function runStateCommand(
  host: CommandHost,
  cmd: (target: { state: EditorState; dispatch: (tr: TransactionSpec) => void }) => boolean,
): RunCommandResult {
  let dispatched = false;
  const ran = cmd({
    state: host.currentState(),
    dispatch: (tr) => {
      dispatched = true;
      host.dispatch(tr);
    },
  });
  return ran && dispatched ? "ran" : "not-applicable";
}

export function executeEditorCommand(host: CommandHost, id: string): RunCommandResult {
  if (!host.isAlive()) return "disposed";

  // edit.* (headless)
  switch (id) {
    case "edit.undo":
      return host.isReadOnly() ? "not-applicable" : runStateCommand(host, undo);
    case "edit.redo":
      return host.isReadOnly() ? "not-applicable" : runStateCommand(host, redo);
    case "edit.selectAll":
      return runStateCommand(host, selectAll);
    case "edit.indent":
      return host.isReadOnly() ? "not-applicable" : runStateCommand(host, indentMore);
    case "edit.dedent":
      return host.isReadOnly() ? "not-applicable" : runStateCommand(host, indentLess);
  }

  // search.* (requires mounted view + search enabled)
  if (
    id === "search.open" ||
    id === "search.next" ||
    id === "search.previous" ||
    id === "search.replace"
  ) {
    const view = host.currentView();
    if (!view || !host.searchEnabled()) return "not-applicable";
    if (id === "search.replace" && host.isReadOnly()) return "not-applicable";
    const fn =
      id === "search.open" || id === "search.replace"
        ? openSearchPanel
        : id === "search.next"
          ? findNext
          : findPrevious;
    return fn(view) ? "ran" : "not-applicable";
  }

  // md.* (markdown creation language only, headless)
  if (id.startsWith("md.")) {
    if (!CORE_COMMAND_IDS.has(id)) return "unknown";
    if (host.language !== "markdown" || host.isReadOnly()) return "not-applicable";
    switch (id) {
      case "md.bold":
        return applyWrap(host, "**", "**");
      case "md.italic":
        return applyWrap(host, "*", "*");
      case "md.strike":
        return applyWrap(host, "~~", "~~");
      case "md.code":
        return applyWrap(host, "`", "`");
      case "md.quote":
        return applyLinePrefix(host, "> ");
      case "md.bulletList":
        return applyLinePrefix(host, "- ");
      case "md.orderedList":
        return applyLinePrefix(host, "1. ");
      default: {
        const match = /^md\.heading\.([1-6])$/.exec(id);
        if (match) {
          return applyLinePrefix(host, `${"#".repeat(Number(match[1]))} `);
        }
        return "unknown";
      }
    }
  }

  // Declared textCommands from currently attached view (language-neutral)
  const declared = host.getTextCommands().find((c) => c.id === id);
  if (declared) {
    if (declared.kind === "wrap") {
      return applyWrap(host, declared.open, declared.close ?? declared.open);
    }
    if (declared.kind === "linePrefix") {
      return applyLinePrefix(host, declared.prefix);
    }
    if (declared.kind === "stripInline") {
      return applyStripInline(host, declared.markers);
    }
  }

  return "unknown";
}
