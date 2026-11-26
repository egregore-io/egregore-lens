import {
  CharCategory,
  Compartment,
  EditorSelection,
  EditorState,
  StateEffect,
  StateField,
  findClusterBreak,
  type Extension,
  type Line,
  type Text,
} from "@codemirror/state";
import { EditorView, keymap, showPanel, type Command, type Panel } from "@codemirror/view";
import { loadVimModule, type VimModule } from "../vim";
import { composedTextStaysText } from "./composition";
import { vimChanges } from "./vimChanges";

// Vim for one Lens editor: loaded lazily on opt-in, applied through its own
// compartment, and fenced so a late load or failure only ever reaches the
// editor and request it belongs to (on -> off -> on, a replaced view, unmount).
//
// An editable editor gets vim itself. A read-only editor never gets vim: it
// gets Lens's own motion/navigation keys (below), so no vim mutation, register,
// macro, or :w can run there. Switching between the two swaps one for the other.
export type VimRecovery = "reload" | "restart";
export type VimStatus =
  | { kind: "off" }
  | { kind: "loading" }
  | { kind: "on" }
  | { kind: "motions" }
  | { kind: "failed"; reason: string; recovery: VimRecovery };

export type VimCallbacks = {
  write: (closeAfter: boolean) => void | Promise<void>;
  close: (force?: boolean) => void;
  isDirty: () => boolean;
};

// ---------------------------------------------------------------------------
// Read-only Vim navigation (strictly read-only: no mutations, registers, saves)
// ---------------------------------------------------------------------------
type Head = { view: EditorView; head: number };
type FindKind = "f" | "F" | "t" | "T";
type ReadOnlyState = {
  countStr: string;
  pending: null | "g" | FindKind;
  lastFind: null | { kind: FindKind; char: string };
  lastSearch: null | { query: string; forward: boolean };
};

const roStates = new WeakMap<EditorView, ReadOnlyState>();
const roState = (view: EditorView): ReadOnlyState => {
  let s = roStates.get(view);
  if (!s) {
    s = { countStr: "", pending: null, lastFind: null, lastSearch: null };
    roStates.set(view, s);
  }
  return s;
};
const takeCount = (view: EditorView): { count: number; explicit: boolean } => {
  const s = roState(view);
  const raw = s.countStr;
  s.countStr = "";
  if (!raw) return { count: 1, explicit: false };
  const parsed = Number.parseInt(raw, 10);
  return { count: Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 100_000) : 1, explicit: true };
};

// The column j and k keep while moving through shorter lines, as vim's does;
// $ asks for the end of every line. Remembered for the position it put the
// cursor at, so any other move forgets it.
const goals = new WeakMap<EditorView, { at: number; column: number }>();
const moveTo = (view: EditorView, pos: number, column?: number) => {
  if (column === undefined) goals.delete(view);
  else goals.set(view, { at: pos, column });
  view.dispatch({ selection: EditorSelection.cursor(pos), scrollIntoView: true, userEvent: "select" });
  return true;
};
const at = (view: EditorView): Head => ({ view, head: view.state.selection.main.head });
const nextIn = (line: Line, pos: number) => line.from + findClusterBreak(line.text, pos - line.from, true);
const prevIn = (line: Line, pos: number) => line.from + findClusterBreak(line.text, pos - line.from, false);
// The start of a line's last character (vim's Normal-mode cursor never sits past it).
const lastOf = (line: Line) => (line.length ? prevIn(line, line.to) : line.from);
// The first character (cluster) that does not start with white space; a
// space carrying a combining mark is white space.
const firstNonBlank = (line: Line) => {
  let pos = line.from;
  while (pos < lastOf(line) && /^\s/.test(line.text.slice(pos - line.from, nextIn(line, pos) - line.from))) pos = nextIn(line, pos);
  return pos;
};
const columnOf = (line: Line, pos: number) => {
  let column = 0;
  for (let p = line.from; p < pos; p = nextIn(line, p)) column += 1;
  return column;
};
const atColumn = (line: Line, column: number) => {
  let pos = line.from;
  for (let c = 0; c < column && pos < lastOf(line); c += 1) pos = nextIn(line, pos);
  return pos;
};
// Across the whole document, a line break counting as one character.
const next = (doc: Text, pos: number) => {
  if (pos >= doc.length) return doc.length;
  const line = doc.lineAt(pos);
  return pos >= line.to ? pos + 1 : nextIn(line, pos);
};
const prev = (doc: Text, pos: number) => {
  if (pos <= 0) return 0;
  const line = doc.lineAt(pos);
  return pos <= line.from ? pos - 1 : prevIn(line, pos);
};
// 0 a line break or space, 1 a word character, 2 anything else, -1 the end.
const kindAt = (state: EditorState, pos: number, bigWord = false) => {
  const { doc } = state;
  if (pos >= doc.length) return -1;
  const line = doc.lineAt(pos);
  if (pos >= line.to) return 0;
  const char = doc.sliceString(pos, nextIn(line, pos));
  if (/^\s/.test(char)) return 0;
  if (bigWord) return 1;
  return state.charCategorizer(pos)(char) === CharCategory.Word ? 1 : 2;
};
const isEmptyLineStart = (doc: Text, pos: number) => {
  const line = doc.lineAt(pos);
  return line.from === pos && line.length === 0;
};
// The last place the cursor can be, and never behind where it started.
const forwardTo = ({ view, head }: Head, pos: number) => {
  const { doc } = view.state;
  return moveTo(view, Math.max(head, Math.min(pos, lastOf(doc.line(doc.lines)))));
};

const stepWordForward = (state: EditorState, startPos: number, bigWord: boolean) => {
  let pos = startPos;
  const kind = kindAt(state, pos, bigWord);
  if (kind > 0) while (kindAt(state, pos, bigWord) === kind) pos = next(state.doc, pos);
  while (kindAt(state, pos, bigWord) === 0) {
    pos = next(state.doc, pos);
    if (isEmptyLineStart(state.doc, pos)) break;
  }
  return Math.max(startPos, Math.min(pos, lastOf(state.doc.line(state.doc.lines))));
};
const stepWordEnd = (state: EditorState, startPos: number, bigWord: boolean) => {
  let pos = next(state.doc, startPos);
  while (kindAt(state, pos, bigWord) === 0) pos = next(state.doc, pos);
  const kind = kindAt(state, pos, bigWord);
  if (kind < 0) return Math.max(startPos, lastOf(state.doc.line(state.doc.lines)));
  while (kindAt(state, next(state.doc, pos), bigWord) === kind) pos = next(state.doc, pos);
  return Math.max(startPos, Math.min(pos, lastOf(state.doc.line(state.doc.lines))));
};
const stepWordBackward = (state: EditorState, startPos: number, bigWord: boolean) => {
  let pos = prev(state.doc, startPos);
  while (pos > 0 && kindAt(state, pos, bigWord) === 0 && !isEmptyLineStart(state.doc, pos)) pos = prev(state.doc, pos);
  const kind = kindAt(state, pos, bigWord);
  if (kind > 0) while (pos > 0 && kindAt(state, prev(state.doc, pos), bigWord) === kind) pos = prev(state.doc, pos);
  return Math.max(0, pos);
};

const horizontal = (step: 1 | -1): Command => (view) => {
  const { count } = takeCount(view);
  let { head } = at(view);
  const line = view.state.doc.lineAt(head);
  for (let i = 0; i < count; i += 1) {
    head = step > 0 ? Math.min(lastOf(line), nextIn(line, head)) : Math.max(line.from, prevIn(line, head));
  }
  return moveTo(view, head);
};
const vertical = (step: 1 | -1): Command => (view) => {
  const { count } = takeCount(view);
  const { head } = at(view);
  const { doc } = view.state;
  const line = doc.lineAt(head);
  const number = Math.min(doc.lines, Math.max(1, line.number + step * count));
  if (number === line.number) return true;
  const remembered = goals.get(view);
  const column = remembered && remembered.at === head ? remembered.column : columnOf(line, head);
  return moveTo(view, atColumn(doc.line(number), column), column);
};
const wordForward = (bigWord: boolean): Command => (view) => {
  const { count } = takeCount(view);
  const start = at(view);
  let pos = start.head;
  for (let i = 0; i < count; i += 1) pos = stepWordForward(view.state, pos, bigWord);
  return forwardTo(start, pos);
};
const wordEnd = (bigWord: boolean): Command => (view) => {
  const { count } = takeCount(view);
  const start = at(view);
  let pos = start.head;
  for (let i = 0; i < count; i += 1) pos = stepWordEnd(view.state, pos, bigWord);
  return forwardTo(start, pos);
};
const wordBackward = (bigWord: boolean): Command => (view) => {
  const { count } = takeCount(view);
  let pos = at(view).head;
  for (let i = 0; i < count; i += 1) pos = stepWordBackward(view.state, pos, bigWord);
  return moveTo(view, Math.max(0, pos));
};
const lineStart: Command = (view) => moveTo(view, view.state.doc.lineAt(at(view).head).from);
const lineFirstNonBlank: Command = (view) => {
  takeCount(view);
  return moveTo(view, firstNonBlank(view.state.doc.lineAt(at(view).head)));
};
const lineEnd: Command = (view) => {
  const { count } = takeCount(view);
  const { doc } = view.state;
  const line = doc.lineAt(at(view).head);
  const target = doc.line(Math.min(doc.lines, line.number + count - 1));
  return moveTo(view, lastOf(target), Infinity);
};
const docFirstLine: Command = (view) => {
  const { count, explicit } = takeCount(view);
  const { doc } = view.state;
  const lineNum = explicit ? Math.min(doc.lines, Math.max(1, count)) : 1;
  return moveTo(view, firstNonBlank(doc.line(lineNum)));
};
const docLastLine: Command = (view) => {
  const { count, explicit } = takeCount(view);
  const { doc } = view.state;
  const lineNum = explicit ? Math.min(doc.lines, Math.max(1, count)) : doc.lines;
  return moveTo(view, firstNonBlank(doc.line(lineNum)));
};

const runCharFind = (view: EditorView, kind: FindKind, char: string, count: number): boolean => {
  const { head } = at(view);
  const line = view.state.doc.lineAt(head);
  const text = line.text;
  const forward = kind === "f" || kind === "t";
  const till = kind === "t" || kind === "T";
  let idx = head - line.from;
  let found = -1;
  for (let n = 0; n < count; n += 1) {
    if (forward) {
      const nextIdx = text.indexOf(char, idx + 1);
      if (nextIdx === -1) return true;
      found = nextIdx;
      idx = nextIdx;
    } else {
      const prevIdx = idx > 0 ? text.lastIndexOf(char, idx - 1) : -1;
      if (prevIdx === -1) return true;
      found = prevIdx;
      idx = prevIdx;
    }
  }
  if (found === -1) return true;
  const target = till ? (forward ? Math.max(0, found - 1) : Math.min(text.length - 1, found + 1)) : found;
  return moveTo(view, line.from + target);
};

const repeatCharFind = (reverse: boolean): Command => (view) => {
  const { count } = takeCount(view);
  const last = roState(view).lastFind;
  if (!last) return true;
  const flip: Record<FindKind, FindKind> = { f: "F", F: "f", t: "T", T: "t" };
  return runCharFind(view, reverse ? flip[last.kind] : last.kind, last.char, count);
};

const MATCH_OPEN: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const MATCH_CLOSE: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
const matchingBracket: Command = (view) => {
  takeCount(view);
  const { doc } = view.state;
  const { head } = at(view);
  const line = doc.lineAt(head);
  let pos = head;
  let ch = doc.sliceString(pos, pos + 1);
  if (!MATCH_OPEN[ch] && !MATCH_CLOSE[ch]) {
    // Vim's % scans forward on the current line for the first bracket.
    let found = -1;
    for (let p = head; p < line.to; p += 1) {
      const c = doc.sliceString(p, p + 1);
      if (MATCH_OPEN[c] || MATCH_CLOSE[c]) {
        found = p;
        ch = c;
        break;
      }
    }
    if (found === -1) return true;
    pos = found;
  }
  if (MATCH_OPEN[ch]) {
    const close = MATCH_OPEN[ch];
    let depth = 0;
    for (let p = pos; p < doc.length; p += 1) {
      const c = doc.sliceString(p, p + 1);
      if (c === ch) depth += 1;
      else if (c === close) {
        depth -= 1;
        if (depth === 0) return moveTo(view, p);
      }
    }
  } else if (MATCH_CLOSE[ch]) {
    const open = MATCH_CLOSE[ch];
    let depth = 0;
    for (let p = pos; p >= 0; p -= 1) {
      const c = doc.sliceString(p, p + 1);
      if (c === ch) depth += 1;
      else if (c === open) {
        depth -= 1;
        if (depth === 0) return moveTo(view, p);
      }
    }
  }
  return true;
};

const paragraphMove = (step: 1 | -1): Command => (view) => {
  const { count } = takeCount(view);
  const { doc } = view.state;
  let lineNum = doc.lineAt(at(view).head).number;
  for (let n = 0; n < count; n += 1) {
    if (step > 0) {
      while (lineNum < doc.lines && doc.line(lineNum).text.trim() === "") lineNum += 1;
      while (lineNum < doc.lines && doc.line(lineNum).text.trim() !== "") lineNum += 1;
    } else {
      while (lineNum > 1 && doc.line(lineNum).text.trim() === "") lineNum -= 1;
      while (lineNum > 1 && doc.line(lineNum).text.trim() !== "") lineNum -= 1;
    }
  }
  return moveTo(view, doc.line(lineNum).from);
};

const visibleLineRange = (view: EditorView): { first: number; last: number } => {
  const { doc } = view.state;
  const scrollDOM = view.scrollDOM;
  if (scrollDOM && scrollDOM.clientHeight > 0) {
    const topBlock = view.lineBlockAtHeight(scrollDOM.scrollTop);
    const bottomBlock = view.lineBlockAtHeight(scrollDOM.scrollTop + scrollDOM.clientHeight - 1);
    return {
      first: doc.lineAt(topBlock.from).number,
      last: doc.lineAt(bottomBlock.from).number,
    };
  }
  const { from, to } = view.viewport;
  return {
    first: doc.lineAt(from).number,
    last: doc.lineAt(to).number,
  };
};

const viewportMotion = (where: "H" | "M" | "L"): Command => (view) => {
  const { count, explicit } = takeCount(view);
  const { doc } = view.state;
  const { first, last } = visibleLineRange(view);
  let targetLine = first;
  if (where === "H") targetLine = Math.min(last, first + (explicit ? count - 1 : 0));
  else if (where === "M") targetLine = Math.floor((first + last) / 2);
  else targetLine = Math.max(first, last - (explicit ? count - 1 : 0));
  return moveTo(view, firstNonBlank(doc.line(targetLine)));
};

const scrollLines = (direction: 1 | -1, fraction: 0.5 | 1): Command => (view) => {
  const { count } = takeCount(view);
  const { doc } = view.state;
  const { first, last } = visibleLineRange(view);
  const visibleCount = Math.max(1, last - first + 1);
  // In jsdom (no layout), visibleCount may cover the whole small doc; fall back to 10/20 lines.
  const baseStep =
    view.scrollDOM && view.scrollDOM.clientHeight > 0
      ? Math.max(1, Math.floor(visibleCount * fraction))
      : fraction === 1
        ? 20
        : 10;
  const currentLine = doc.lineAt(at(view).head).number;
  const nextLine = Math.min(doc.lines, Math.max(1, currentLine + direction * baseStep * count));
  return moveTo(view, firstNonBlank(doc.line(nextLine)));
};

const runReadOnlySearch = (view: EditorView, query: string, forward: boolean): boolean => {
  if (!query) return false;
  const text = view.state.doc.toString();
  const { head } = at(view);
  let match = -1;
  if (forward) {
    match = text.indexOf(query, Math.min(text.length, head + 1));
    if (match === -1) match = text.indexOf(query, 0);
  } else {
    match = head > 0 ? text.lastIndexOf(query, head - 1) : -1;
    if (match === -1) match = text.lastIndexOf(query);
  }
  if (match === -1) return false;
  moveTo(view, match);
  return true;
};

type ReadOnlySearchPromptState = { forward: boolean } | null;
const setReadOnlySearchEffect = StateEffect.define<ReadOnlySearchPromptState>();
const readOnlySearchField = StateField.define<ReadOnlySearchPromptState>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setReadOnlySearchEffect)) return effect.value;
    }
    return value;
  },
  provide: (field) =>
    showPanel.from(field, (promptState) => {
      if (!promptState) return null;
      return (view: EditorView): Panel => {
        const dom = document.createElement("div");
        dom.className = "cm-vim-panel";
        const prefix = document.createElement("span");
        prefix.textContent = promptState.forward ? "/" : "?";
        const input = document.createElement("input");
        input.type = "text";
        input.setAttribute("aria-label", promptState.forward ? "Search forward" : "Search backward");
        const close = () => {
          view.dispatch({ effects: setReadOnlySearchEffect.of(null) });
          view.focus();
        };
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            const query = input.value;
            if (query) {
              roState(view).lastSearch = { query, forward: promptState.forward };
              runReadOnlySearch(view, query, promptState.forward);
            }
            close();
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        });
        dom.appendChild(prefix);
        dom.appendChild(input);
        return {
          dom,
          mount() {
            input.focus();
          },
        };
      };
    }),
});

const wordUnderCursor = (view: EditorView): string => {
  const { state } = view;
  const { head } = at(view);
  if (kindAt(state, head) !== 1) return "";
  let start = head;
  while (start > 0 && kindAt(state, prev(state.doc, start)) === 1) start = prev(state.doc, start);
  let end = head;
  while (kindAt(state, end) === 1) end = next(state.doc, end);
  return state.doc.sliceString(start, end);
};

const readOnlyKeyHandler = EditorView.domEventHandlers({
  keydown(event, view) {
    if (event.isComposing || event.keyCode === 229) return false;
    // Let inputs inside panels (e.g. search prompt, Find panel) handle their own typing.
    if (event.target instanceof HTMLElement && event.target.closest(".cm-panel")) return false;
    const state = roState(view);

    // Handle pending single-key prefixes: g, f, F, t, T
    if (state.pending) {
      if (event.key === "Escape") {
        state.pending = null;
        state.countStr = "";
        event.preventDefault();
        return true;
      }
      if (event.ctrlKey || event.metaKey || event.altKey || event.key.length !== 1) {
        if (event.key === "Shift" || event.key === "Control" || event.key === "Alt" || event.key === "Meta") return false;
        state.pending = null;
        state.countStr = "";
        return false;
      }
      const pending = state.pending;
      state.pending = null;
      if (pending === "g") {
        if (event.key === "g") {
          event.preventDefault();
          docFirstLine(view);
          return true;
        }
        state.countStr = "";
        return false;
      }
      const { count } = takeCount(view);
      state.lastFind = { kind: pending, char: event.key };
      event.preventDefault();
      runCharFind(view, pending, event.key, count);
      return true;
    }

    // Ctrl scrolling: Ctrl-d / Ctrl-u / Ctrl-f / Ctrl-b
    if (event.ctrlKey && !event.metaKey && !event.altKey) {
      const k = event.key.toLowerCase();
      if (k === "d") {
        event.preventDefault();
        scrollLines(1, 0.5)(view);
        return true;
      }
      if (k === "u") {
        event.preventDefault();
        scrollLines(-1, 0.5)(view);
        return true;
      }
      if (k === "f") {
        event.preventDefault();
        scrollLines(1, 1)(view);
        return true;
      }
      if (k === "b") {
        event.preventDefault();
        scrollLines(-1, 1)(view);
        return true;
      }
      return false;
    }

    if (event.metaKey || event.altKey) return false;

    if (event.key === "Escape") {
      if (state.countStr) {
        state.countStr = "";
        event.preventDefault();
        return true;
      }
      return false;
    }

    // Numeric counts
    if (/^[1-9]$/.test(event.key) || (event.key === "0" && state.countStr.length > 0)) {
      state.countStr += event.key;
      event.preventDefault();
      return true;
    }

    // Prefix starters
    if (event.key === "g" || event.key === "f" || event.key === "F" || event.key === "t" || event.key === "T") {
      state.pending = event.key;
      event.preventDefault();
      return true;
    }

    // Search prompts
    if (event.key === "/" || event.key === "?") {
      state.countStr = "";
      event.preventDefault();
      view.dispatch({ effects: setReadOnlySearchEffect.of({ forward: event.key === "/" }) });
      return true;
    }
    if (event.key === "n" || event.key === "N") {
      const { count } = takeCount(view);
      if (state.lastSearch) {
        const forward = event.key === "n" ? state.lastSearch.forward : !state.lastSearch.forward;
        for (let i = 0; i < count; i += 1) runReadOnlySearch(view, state.lastSearch.query, forward);
      }
      event.preventDefault();
      return true;
    }
    if (event.key === "*" || event.key === "#") {
      const { count } = takeCount(view);
      const word = wordUnderCursor(view);
      if (word) {
        const forward = event.key === "*";
        state.lastSearch = { query: word, forward };
        for (let i = 0; i < count; i += 1) runReadOnlySearch(view, word, forward);
      }
      event.preventDefault();
      return true;
    }

    return false;
  },
});

const readOnlyMotions: Extension = [
  // Focusable, so the motions can be used from the keyboard.
  EditorView.contentAttributes.of({ tabindex: "0" }),
  readOnlySearchField,
  readOnlyKeyHandler,
  keymap.of([
    { key: "h", run: horizontal(-1) },
    { key: "l", run: horizontal(1) },
    { key: "j", run: vertical(1) },
    { key: "k", run: vertical(-1) },
    { key: "w", run: wordForward(false) },
    { key: "e", run: wordEnd(false) },
    { key: "b", run: wordBackward(false) },
    { key: "W", run: wordForward(true) },
    { key: "E", run: wordEnd(true) },
    { key: "B", run: wordBackward(true) },
    { key: "0", run: lineStart },
    { key: "^", run: lineFirstNonBlank },
    { key: "$", run: lineEnd },
    { key: "G", run: docLastLine },
    { key: ";", run: repeatCharFind(false) },
    { key: ",", run: repeatCharFind(true) },
    { key: "%", run: matchingBracket },
    { key: "{", run: paragraphMove(-1) },
    { key: "}", run: paragraphMove(1) },
    { key: "H", run: viewportMotion("H") },
    { key: "M", run: viewportMotion("M") },
    { key: "L", run: viewportMotion("L") },
  ]),
];

// ---------------------------------------------------------------------------
// Editable Vim extensions: IME pending-command cleanup, Ex commands, da" fix
// ---------------------------------------------------------------------------

// A command left pending in Normal or Visual mode when a composition
// commits is abandoned, as vim's own clearInputState does: a fresh input
// state, no literal expected, and the command-done signal (the adapter
// clears its status). Nothing runs, no register or count is touched, the
// mode stays. Not in Insert mode, and only when something is pending.
type PendingVim = {
  insertMode?: boolean;
  expectLiteralNext?: boolean;
  inputState?: {
    constructor: new () => unknown;
    keyBuffer: unknown[];
    operator: unknown;
    motion: unknown;
    prefixRepeat: unknown[];
    motionRepeat: unknown[];
    registerName?: string;
  };
};
const abandonPendingCommand = (module: VimModule) => (view: EditorView) => {
  const cm = module.getCM(view);
  const vim = (cm as unknown as { state?: { vim?: PendingVim } } | null)?.state?.vim;
  const pending = vim?.inputState;
  if (!cm || !vim || !pending || vim.insertMode) return;
  const somethingPending =
    vim.expectLiteralNext ||
    pending.keyBuffer.length > 0 ||
    pending.operator != null ||
    pending.motion != null ||
    pending.prefixRepeat.length > 0 ||
    pending.motionRepeat.length > 0 ||
    pending.registerName !== undefined;
  if (!somethingPending) return;
  vim.inputState = new pending.constructor() as PendingVim["inputState"];
  vim.expectLiteralNext = false;
  module.CodeMirror.signal(cm, "vim-command-done", "composition");
};

type ExCm = {
  cm6?: EditorView;
  openNotification?: (template: Node, options: { bottom?: boolean; duration?: number }) => void;
};
type ExParams = { bang?: boolean; argString?: string };

const callbacksFor = new WeakMap<EditorView, VimCallbacks>();
const defined = new WeakSet<object>();

function writeFromEx(cm: ExCm, closeAfter: boolean) {
  const view = cm.cm6;
  const callbacks = view && callbacksFor.get(view);
  if (!view || !callbacks) return;
  const showFailure = (error: unknown) => {
    if (callbacksFor.get(view) !== callbacks) return;
    const notice = document.createElement("span");
    notice.textContent = error instanceof Error ? error.message : String(error);
    cm.openNotification?.(notice, { bottom: true, duration: 4000 });
  };
  try {
    callbacks.write(closeAfter)?.catch(showFailure);
  } catch (error) {
    showFailure(error);
  }
}

function defineLensVimExtensions(module: VimModule) {
  if (defined.has(module.Vim)) return;
  defined.add(module.Vim);

  // :w — saves the requesting editor through its own save path.
  module.Vim.defineEx("write", "w", (cm: ExCm) => {
    writeFromEx(cm, false);
  });

  // :q / :q! — closes if clean, or refuses when dirty unless ! is given.
  module.Vim.defineEx("quit", "q", (cm: ExCm, params?: ExParams) => {
    const view = cm.cm6;
    if (!view) return;
    const cb = callbacksFor.get(view);
    if (!cb) return;
    const force = Boolean(params?.bang || params?.argString?.trim().startsWith("!"));
    if (!force && cb.isDirty()) {
      if (typeof document !== "undefined") {
        const notice = document.createElement("span");
        notice.textContent = "E37: No write since last change (add ! to override)";
        cm.openNotification?.(notice, { bottom: true, duration: 4000 });
      }
      return;
    }
    cb.close(force);
  });

  // :wq — saves and closes.
  module.Vim.defineEx("wq", "wq", (cm: ExCm) => {
    writeFromEx(cm, true);
  });

  // :x / :xit / :exit — saves only if dirty, then closes.
  const xit = (cm: ExCm) => {
    const view = cm.cm6;
    if (!view) return;
    const cb = callbacksFor.get(view);
    if (!cb) return;
    if (cb.isDirty()) writeFromEx(cm, true);
    else cb.close(false);
  };
  module.Vim.defineEx("xit", "x", xit);
  module.Vim.defineEx("exit", "exi", xit);

  // Parity fix for a", a', a` (:help a"): include trailing horizontal whitespace
  // after the closing quote, or leading horizontal whitespace if none trails.
  const vimApi = module.Vim as unknown as {
    defineMotion: (
      name: string,
      fn: (
        cm: { getLine: (n: number) => string; getTokenTypeAt?: (pos: { line: number; ch: number }) => string },
        head: { line: number; ch: number },
        motionArgs: { selectedCharacter?: string },
      ) => [{ line: number; ch: number }, { line: number; ch: number }] | null,
    ) => void;
    mapCommand: (
      keys: string,
      type: string,
      name: string,
      args?: Record<string, unknown>,
      extra?: Record<string, unknown>,
    ) => void;
  };
  vimApi.defineMotion("lensAroundQuote", (cm, head, motionArgs) => {
    const symb = motionArgs.selectedCharacter;
    if (!symb) return null;
    const line = cm.getLine(head.line);
    if (typeof line !== "string") return null;
    let cur = head.ch;
    const firstIndex = line.indexOf(symb);
    if (firstIndex === -1) return null;

    let start = -1;
    let end = -1;
    if (cur < firstIndex) {
      cur = firstIndex;
    } else if (firstIndex < cur && line[cur] === symb) {
      const tokenAfter = cm.getTokenTypeAt?.({ line: head.line, ch: cur + 1 }) ?? "";
      const tokenBefore = cm.getTokenTypeAt?.({ line: head.line, ch: cur }) ?? "";
      const isStringStart = /string/.test(tokenAfter) && !/string/.test(tokenBefore);
      if (!isStringStart) {
        end = cur;
        cur -= 1;
      }
    }

    if (line[cur] === symb && end === -1) {
      start = cur;
    } else {
      for (let i = cur; i >= 0; i -= 1) {
        if (line[i] === symb) {
          start = i;
          break;
        }
      }
    }
    if (start !== -1 && end === -1) {
      for (let i = start + 1; i < line.length; i += 1) {
        if (line[i] === symb) {
          end = i;
          break;
        }
      }
    }
    if (start === -1 || end === -1) return null;

    let from = start;
    let to = end + 1;
    // Include trailing spaces/tabs if present; otherwise include leading spaces/tabs.
    let trailing = to;
    while (trailing < line.length && (line[trailing] === " " || line[trailing] === "\t")) {
      trailing += 1;
    }
    if (trailing > to) {
      to = trailing;
    } else {
      let leading = from;
      while (leading > 0 && (line[leading - 1] === " " || line[leading - 1] === "\t")) {
        leading -= 1;
      }
      from = leading;
    }

    return [
      { line: head.line, ch: from },
      { line: head.line, ch: to },
    ];
  });
  for (const quote of ['"', "'", "`"]) {
    vimApi.mapCommand(`a${quote}`, "motion", "lensAroundQuote", { selectedCharacter: quote });
  }
}

// How a failed load can be recovered. The editor offers no Retry: no failure
// is known to clear within the same page.
const REFUSED = /Vim keys are unavailable/;
const recoveryFor = (message: string): VimRecovery => (REFUSED.test(message) ? "restart" : "reload");

export class VimMode {
  readonly compartment = new Compartment();
  private wanted = false;
  private editable = false;
  private generation = 0;
  private view: EditorView | null = null;
  private status: VimStatus = { kind: "off" };
  private readonly listeners = new Set<() => void>();
  private readonly callbacks: VimCallbacks;

  constructor(callbacksOrSave: VimCallbacks | (() => void)) {
    this.callbacks =
      typeof callbacksOrSave === "function"
        ? { write: callbacksOrSave, close: () => {}, isDirty: () => false }
        : callbacksOrSave;
  }

  extension(): Extension {
    return this.compartment.of([]);
  }

  getStatus = (): VimStatus => this.status;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The editor's view was created (or replaced): apply the wanted state to it. */
  attach(view: EditorView) {
    this.view = view;
    this.request();
  }

  /** The view is going away: nothing pending may reach it. */
  detach(view: EditorView) {
    if (this.view !== view) return;
    this.generation += 1;
    callbacksFor.delete(view);
    this.view = null;
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.wanted) return;
    this.wanted = enabled;
    this.request();
  }

  /** Editable editors get vim; read-only ones get the motions only. */
  setEditable(editable: boolean) {
    if (editable === this.editable) return;
    this.editable = editable;
    if (this.wanted) this.request();
  }

  destroy() {
    this.generation += 1;
    if (this.view) callbacksFor.delete(this.view);
    this.view = null;
    this.listeners.clear();
  }

  private request() {
    const generation = ++this.generation;
    const view = this.view;
    if (!view) return;
    callbacksFor.delete(view);
    if (!this.wanted) {
      view.dispatch({ effects: this.compartment.reconfigure([]) });
      this.setStatus({ kind: "off" });
      return;
    }
    if (!this.editable) {
      view.dispatch({ effects: this.compartment.reconfigure(readOnlyMotions) });
      this.setStatus({ kind: "motions" });
      return;
    }
    // Plain editing while vim loads (and if it fails).
    view.dispatch({ effects: this.compartment.reconfigure([]) });
    this.setStatus({ kind: "loading" });
    loadVimModule().then(
      (module) => {
        if (generation !== this.generation || this.view !== view) return;
        defineLensVimExtensions(module);
        callbacksFor.set(view, this.callbacks);
        view.dispatch({
          effects: this.compartment.reconfigure([
            composedTextStaysText(abandonPendingCommand(module)),
            // Visual block (Ctrl-V) is one selection range per line; without
            // this CodeMirror merges them into one. Only while vim is on.
            EditorState.allowMultipleSelections.of(true),
            module.vim({ status: true }),
            vimChanges(module),
          ]),
        });
        this.setStatus({ kind: "on" });
      },
      (error: unknown) => {
        if (generation !== this.generation || this.view !== view) return;
        const reason = error instanceof Error ? error.message : String(error);
        this.setStatus({ kind: "failed", reason, recovery: recoveryFor(reason) });
      },
    );
  }

  private setStatus(status: VimStatus) {
    this.status = status;
    for (const listener of this.listeners) listener();
  }
}
