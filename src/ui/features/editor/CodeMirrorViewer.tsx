import { useEffect, useMemo, useRef } from "react";
import { Compartment, EditorState, Text, Transaction, type Extension } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  bracketMatching,
  foldGutter,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { tags } from "@lezer/highlight";

const lensCodeTheme = EditorView.theme({
  "&": {
    height: "100%",
    backgroundColor: "var(--lens-bg-primary)",
    color: "var(--lens-text-secondary)",
    fontSize: "var(--lens-text-xs)",
  },
  "&.cm-focused": {
    outline:
      "var(--lens-border-width) solid var(--lens-border-focus)",
    outlineOffset: "calc(-1 * var(--lens-border-width))",
  },
  ".cm-scroller": {
    fontFamily: "var(--lens-font-code)",
    lineHeight: "1.65",
  },
  ".cm-content": {
    minHeight: "100%",
    caretColor: "var(--lens-text-primary)",
    padding: "var(--lens-space-3) 0",
  },
  ".cm-line": {
    padding: "0 var(--lens-space-4)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--lens-bg-secondary)",
    borderRight:
      "var(--lens-border-width) solid var(--lens-border-subtle)",
    color: "var(--lens-text-faint)",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "3.2ch",
    padding: "0 var(--lens-space-2)",
  },
  ".cm-foldGutter .cm-gutterElement": {
    padding: "0 var(--lens-space-1)",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--lens-bg-active)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--lens-bg-hover)",
    color: "var(--lens-text-muted)",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "var(--lens-accent-faint)",
    },
  ".cm-cursor": {
    borderLeftColor: "var(--lens-text-primary)",
  },
  ".cm-matchingBracket": {
    backgroundColor: "var(--lens-accent-faint)",
    outline:
      "var(--lens-border-width) solid var(--lens-border-focus)",
  },
  ".cm-foldPlaceholder": {
    border:
      "var(--lens-border-width) solid var(--lens-border-default)",
    borderRadius: "var(--lens-radius-xs)",
    backgroundColor: "var(--lens-bg-tertiary)",
    color: "var(--lens-text-muted)",
  },
});

const lensHighlightStyle = HighlightStyle.define([
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: "var(--lens-syntax-comment)",
    fontStyle: "italic",
  },
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.modifier],
    color: "var(--lens-syntax-keyword)",
    fontWeight: "600",
  },
  {
    tag: [tags.tagName],
    color: "var(--lens-syntax-tag)",
    fontWeight: "600",
  },
  {
    tag: [tags.attributeName],
    color: "var(--lens-syntax-attr)",
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: "var(--lens-syntax-function)",
    fontWeight: "500",
  },
  {
    tag: [tags.definition(tags.name), tags.className, tags.typeName],
    color: "var(--lens-syntax-type)",
    fontWeight: "500",
  },
  {
    tag: [tags.propertyName],
    color: "var(--lens-syntax-property)",
  },
  {
    tag: [tags.string, tags.special(tags.string)],
    color: "var(--lens-syntax-string)",
  },
  {
    tag: [tags.number],
    color: "var(--lens-syntax-number)",
  },
  {
    tag: [tags.bool, tags.atom, tags.null, tags.constant(tags.name)],
    color: "var(--lens-syntax-const)",
  },
  {
    tag: [tags.regexp, tags.escape],
    color: "var(--lens-syntax-escape)",
  },
  {
    tag: [tags.name, tags.variableName],
    color: "var(--lens-syntax-plain)",
  },
  {
    tag: [tags.heading, tags.strong],
    color: "var(--lens-text-primary)",
    fontWeight: "700",
  },
  {
    tag: [tags.emphasis],
    color: "var(--lens-text-secondary)",
    fontStyle: "italic",
  },
  {
    tag: [tags.link, tags.url],
    color: "var(--lens-md-link)",
    textDecoration: "none",
  },
  {
    tag: [tags.quote],
    color: "var(--lens-text-muted)",
  },
  {
    tag: [tags.meta],
    color: "var(--lens-syntax-comment)",
  },
  {
    tag: [
      tags.punctuation,
      tags.operator,
      tags.separator,
      tags.paren,
      tags.brace,
      tags.squareBracket,
      tags.angleBracket,
    ],
    color: "var(--lens-syntax-punct)",
  },
  {
    tag: [tags.invalid],
    color: "var(--lens-danger)",
  },
]);

export default function CodeMirrorViewer({
  contents,
  editable = false,
  onChange,
  onCursorChange,
  onSave,
  path,
}: {
  contents: string;
  editable?: boolean;
  onChange?: (contents: string) => void;
  onCursorChange?: (position: { line: number; column: number }) => void;
  onSave?: (contents: string) => void;
  path: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const docRef = useRef(contents);
  const onChangeRef = useRef(onChange);
  const onCursorChangeRef = useRef(onCursorChange);
  const onSaveRef = useRef(onSave);
  const applyingExternalContentRef = useRef(false);
  const editableCompartment = useMemo(() => new Compartment(), []);
  const appearanceCompartment = useMemo(() => new Compartment(), []);
  const lineEndingCompartment = useMemo(() => new Compartment(), []);
  const language = useMemo(() => languageForPath(path), [path]);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onCursorChangeRef.current = onCursorChange;
  }, [onCursorChange]);

  useEffect(() => {
    onSaveRef.current = onSave;
  }, [onSave]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const extensions: Extension[] = [
      editableCompartment.of([
        EditorState.readOnly.of(!editable),
        EditorView.editable.of(editable),
        EditorView.contentAttributes.of({
          "aria-label": editable ? `Edit ${path}` : `View ${path}`,
        }),
      ]),
      appearanceCompartment.of(
        EditorView.darkTheme.of(document.documentElement.dataset.theme !== "light"),
      ),
      lineNumbers(),
      foldGutter(),
      drawSelection(),
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      highlightActiveLine(),
      indentOnInput(),
      bracketMatching(),
      syntaxHighlighting(lensHighlightStyle, { fallback: true }),
      lensCodeTheme,
      EditorView.lineWrapping,
      language,
      lineEndingCompartment.of(lineEndingExtension(contents)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const next = serialize(update.state);
          docRef.current = next;
          if (!applyingExternalContentRef.current) {
            onChangeRef.current?.(next);
          }
        }
        if (update.selectionSet || update.docChanged) {
          onCursorChangeRef.current?.(cursorPosition(update.view));
        }
      }),
    ];
    const handleKeyDown = (event: KeyboardEvent) => {
      const save = onSaveRef.current;
      if (!save || event.key.toLowerCase() !== "s") return;
      if (!event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      save(docRef.current);
    };
    host.addEventListener("keydown", handleKeyDown);

    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: contents,
        extensions,
      }),
    });
    viewRef.current = view;
    onCursorChangeRef.current?.(cursorPosition(view));

    return () => {
      host.removeEventListener("keydown", handleKeyDown);
      viewRef.current = null;
      view.destroy();
    };
  }, [appearanceCompartment, editableCompartment, lineEndingCompartment, language]);

  useEffect(() => {
    const syncAppearance = () => {
      viewRef.current?.dispatch({
        effects: appearanceCompartment.reconfigure(
          EditorView.darkTheme.of(
            document.documentElement.dataset.theme !== "light",
          ),
        ),
      });
    };
    const observer = new MutationObserver(syncAppearance);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    window.addEventListener("lens:appearance-changed", syncAppearance);
    return () => {
      observer.disconnect();
      window.removeEventListener("lens:appearance-changed", syncAppearance);
    };
  }, [appearanceCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    const nextContents = contents;
    if (!view) {
      docRef.current = nextContents;
      return;
    }
    if (serialize(view.state) === nextContents) {
      docRef.current = nextContents;
      return;
    }
    // An external refresh is not the user's edit: apply only the part that
    // differs, outside the undo history. The user's own earlier edits stay on
    // the stack (mapped through the refresh), so Undo removes them and never
    // brings back text the refresh replaced.
    //
    // Both sides are compared in document coordinates: lines joined with
    // "\n", one position per line break, whatever the file's endings. The
    // inserted part is passed as already-split lines, so no separator setting
    // can turn it into extra or missing breaks. If the file's line-ending kind
    // changed, the separator switches in the same transaction.
    const nextLines = splitLines(nextContents);
    const change = externalDifference(view.state.doc.toString(), nextLines.join("\n"));
    const separatorChanged =
      (view.state.facet(EditorState.lineSeparator) ?? null) !== lineSeparatorFor(nextContents);
    if (change.from === change.to && change.insert === "" && !separatorChanged) {
      docRef.current = nextContents;
      return;
    }
    applyingExternalContentRef.current = true;
    try {
      view.dispatch({
        changes: { from: change.from, to: change.to, insert: Text.of(change.insert.split("\n")) },
        effects: separatorChanged
          ? lineEndingCompartment.reconfigure(lineEndingExtension(nextContents))
          : [],
        annotations: Transaction.addToHistory.of(false),
      });
    } finally {
      applyingExternalContentRef.current = false;
    }
    docRef.current = nextContents;
    onCursorChangeRef.current?.(cursorPosition(view));
  }, [contents, lineEndingCompartment]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: editableCompartment.reconfigure([
        EditorState.readOnly.of(!editable),
        EditorView.editable.of(editable),
        EditorView.contentAttributes.of({
          "aria-label": editable ? `Edit ${path}` : `View ${path}`,
        }),
      ]),
    });
  }, [editable, editableCompartment, path]);

  return <div className="code-editor-viewer" ref={hostRef} />;
}

// The text as the file holds it: lines joined with the document's own
// separator (state.lineBreak), never doc.toString(), which always uses "\n".
function serialize(state: EditorState): string {
  return state.sliceDoc(0, state.doc.length);
}

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

// A file that uses only CRLF, or only CR, keeps that separator: CodeMirror
// then splits on it alone and joins with it, Enter inserts it, and pasted or
// dropped text is converted to it. LF files, files with no line breaks and
// files that mix kinds keep CodeMirror's default (split on any, join with LF).
function lineSeparatorFor(text: string): "\r\n" | "\r" | null {
  const crlf = /\r\n/.test(text);
  const lf = /(^|[^\r])\n/.test(text);
  const cr = /\r(?!\n)/.test(text);
  if (crlf && !lf && !cr) return "\r\n";
  if (cr && !lf && !crlf) return "\r";
  return null;
}

function lineEndingExtension(text: string): Extension {
  const separator = lineSeparatorFor(text);
  if (!separator) return [];
  return [
    EditorState.lineSeparator.of(separator),
    EditorView.clipboardInputFilter.of((input) => input.replace(/\r\n|\r|\n/g, separator)),
  ];
}

// The smallest single replacement that turns `current` into `next`: the
// common prefix and suffix stay untouched. Bounds never split a UTF-16
// surrogate pair.
function externalDifference(current: string, next: string) {
  const limit = Math.min(current.length, next.length);
  let from = 0;
  while (from < limit && current.charCodeAt(from) === next.charCodeAt(from)) from += 1;
  if (from > 0 && isHighSurrogate(current.charCodeAt(from - 1))) from -= 1;
  let currentEnd = current.length;
  let nextEnd = next.length;
  while (
    currentEnd > from &&
    nextEnd > from &&
    current.charCodeAt(currentEnd - 1) === next.charCodeAt(nextEnd - 1)
  ) {
    currentEnd -= 1;
    nextEnd -= 1;
  }
  if (currentEnd < current.length && isLowSurrogate(current.charCodeAt(currentEnd))) {
    currentEnd += 1;
    nextEnd += 1;
  }
  return { from, to: currentEnd, insert: next.slice(from, nextEnd) };
}

function isHighSurrogate(code: number) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function cursorPosition(view: EditorView) {
  const head = view.state.selection.main.head;
  const line = view.state.doc.lineAt(head);
  return {
    line: line.number,
    column: head - line.from + 1,
  };
}

function languageForPath(path: string) {
  if (/\.(md|markdown|mdx)$/i.test(path)) return markdown();
  if (/\.(js|jsx|mjs|cjs|ts|tsx)$/i.test(path)) {
    return javascript({ jsx: true, typescript: /\.(ts|tsx)$/i.test(path) });
  }
  if (/\.py$/i.test(path)) return python();
  return [];
}
