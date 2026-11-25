import {
  Annotation,
  ChangeSet,
  EditorState,
  Transaction,
  type Extension,
  type Text,
} from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { isolateHistory } from "@codemirror/commands";
import type { EditorRange, LineBreakKind } from "./types";

export const MIXED_LINE_ENDINGS_REASON =
  "This file mixes line endings. Editing is off so they are not changed.";

export const externalChange = Annotation.define<boolean>();

export type LineEndingAnalysis = Readonly<{
  lineBreaks: LineBreakKind;
  mixedLineEndings: boolean;
  readOnlyReason?: string;
  separator: "\r\n" | "\r" | "\n";
}>;

export type MixedSource = Readonly<{
  text(): string;
  slice(doc: Text, range: EditorRange): string;
}>;

let serializationCalls = 0;

export function fullSerializationCount(): number {
  return serializationCalls;
}

export function detectLineBreaks(text: string): LineBreakKind {
  let lf = false;
  let crlf = false;
  let cr = false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        crlf = true;
        i += 1;
      } else {
        cr = true;
      }
    } else if (code === 10) {
      lf = true;
    }
    if (Number(lf) + Number(crlf) + Number(cr) > 1) return "mixed";
  }
  return crlf ? "crlf" : cr ? "cr" : lf ? "lf" : "none";
}

export function analyzeLineEndings(text: string): LineEndingAnalysis {
  const lineBreaks = detectLineBreaks(text);
  if (lineBreaks === "mixed") {
    return Object.freeze({
      lineBreaks,
      mixedLineEndings: true,
      readOnlyReason: MIXED_LINE_ENDINGS_REASON,
      separator: "\n",
    });
  }
  return Object.freeze({
    lineBreaks,
    mixedLineEndings: false,
    separator: lineBreaks === "crlf" ? "\r\n" : lineBreaks === "cr" ? "\r" : "\n",
  });
}

export function lineSeparatorFor(kind: LineBreakKind): "\r\n" | "\r" | undefined {
  if (kind === "crlf") return "\r\n";
  if (kind === "cr") return "\r";
  return undefined;
}

export function toSeparator(text: string, separator: string): string {
  return text.replace(/\r\n|\r|\n/g, separator);
}

/** Single outward full-document serializer. Uses state.lineBreak; never Text#toString. */
export function serializeDocument(state: EditorState): string {
  serializationCalls += 1;
  return state.sliceDoc(0, state.doc.length);
}

/** Alias for serializeDocument. */
export const serializeDoc = serializeDocument;

/** Single outward range serializer in CodeMirror document units. */
export function serializeRange(state: EditorState, range: EditorRange): string {
  return state.sliceDoc(range.from, range.to);
}

function hasUnknownAnnotations(
  tr: Transaction,
  kept: readonly Annotation<unknown>["type"][],
): boolean {
  const raw = (tr as unknown as { annotations?: readonly Annotation<unknown>[] }).annotations;
  if (!Array.isArray(raw)) return true;
  for (const ann of raw) {
    if (ann.type === Transaction.time) continue;
    if (!kept.includes(ann.type)) return true;
  }
  return false;
}

export function normalizeInsertedBreaks(
  separator: "\r\n" | "\r",
  report: (reason: string) => void = () => {},
): Extension {
  const kept = [
    Transaction.userEvent,
    Transaction.addToHistory,
    isolateHistory,
    externalChange,
  ] as const;

  return EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged) return tr;
    let rewrite = false;
    tr.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => {
      for (let i = 1; !rewrite && i <= inserted.lines; i += 1) {
        if (/[\r\n]/.test(inserted.line(i).text)) rewrite = true;
      }
    });
    if (!rewrite) return tr;
    if (hasUnknownAnnotations(tr, kept)) {
      report("dropped a transaction that inserted raw line breaks");
      return [];
    }

    const fixups: { from: number; to: number; insert: string }[] = [];
    tr.changes.iterChanges((_fromA, _toA, fromB, toB) => {
      const raw = tr.newDoc.sliceString(fromB, toB, separator);
      const fixed = toSeparator(raw, separator);
      if (fixed !== raw) {
        fixups.push({ from: fromB, to: toB, insert: fixed });
      }
    });
    const fixupSet = ChangeSet.of(fixups, tr.newDoc.length, separator);
    const changes = tr.changes.compose(fixupSet);
    const selection = tr.selection?.map(fixupSet);
    return {
      changes,
      selection,
      effects: tr.effects,
      scrollIntoView: tr.scrollIntoView,
      annotations: kept.flatMap((type) => {
        const value = tr.annotation(type as never);
        return value === undefined ? [] : [(type as typeof isolateHistory).of(value as never)];
      }),
    };
  });
}

export function separatorClipboardFilter(): Extension {
  return EditorView.clipboardInputFilter.of((text, state) => toSeparator(text, state.lineBreak));
}

export function lineSeparatorExtension(
  kind: LineBreakKind,
  report: (reason: string) => void = () => {},
): Extension {
  const sep = lineSeparatorFor(kind);
  if (!sep) return [];
  return [
    EditorState.lineSeparator.of(sep),
    separatorClipboardFilter(),
    normalizeInsertedBreaks(sep, report),
  ];
}

export function createMixedSource(original: string): MixedSource {
  const lineStarts: number[] = [0];
  for (let i = 0; i < original.length; i += 1) {
    const code = original.charCodeAt(i);
    if (code === 13) {
      if (original.charCodeAt(i + 1) === 10) {
        i += 1;
      }
      lineStarts.push(i + 1);
    } else if (code === 10) {
      lineStarts.push(i + 1);
    }
  }

  const toOriginalOffset = (doc: Text, pos: number): number => {
    const line = doc.lineAt(pos);
    const col = pos - line.from;
    return lineStarts[line.number - 1] + col;
  };

  return Object.freeze({
    text: () => original,
    slice: (doc: Text, range: EditorRange) =>
      original.slice(toOriginalOffset(doc, range.from), toOriginalOffset(doc, range.to)),
  });
}
