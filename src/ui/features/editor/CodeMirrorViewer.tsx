import { useEffect, useMemo, useRef } from "react";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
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
  const historyCompartment = useMemo(() => new Compartment(), []);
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
      historyCompartment.of(history()),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      highlightActiveLine(),
      indentOnInput(),
      bracketMatching(),
      syntaxHighlighting(lensHighlightStyle, { fallback: true }),
      lensCodeTheme,
      EditorView.lineWrapping,
      language,
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const next = update.state.doc.toString();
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
  }, [appearanceCompartment, editableCompartment, historyCompartment, language]);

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
    const current = view.state.doc.toString();
    if (current === nextContents) {
      docRef.current = nextContents;
      return;
    }
    // An external refresh replaces the whole text, so it is not an undoable
    // edit, and the undo history recorded against the old text no longer
    // applies. Drop the history with the change, then start a fresh one, so
    // Undo can never bring the old text back.
    applyingExternalContentRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: nextContents },
        effects: historyCompartment.reconfigure([]),
      });
      view.dispatch({ effects: historyCompartment.reconfigure(history()) });
    } finally {
      applyingExternalContentRef.current = false;
    }
    docRef.current = nextContents;
    onCursorChangeRef.current?.(cursorPosition(view));
  }, [contents, historyCompartment]);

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
