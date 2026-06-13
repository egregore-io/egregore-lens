import { useEffect, useMemo, useRef } from "react";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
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

const lensCodeTheme = EditorView.theme(
  {
    "&": {
      height: "100%",
      backgroundColor: "var(--lens-bg-primary)",
      color: "var(--lens-text-secondary)",
      fontSize: "var(--lens-text-xs)",
    },
    "&.cm-focused": {
      outline: "0",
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
  },
  { dark: true },
);

const lensHighlightStyle = HighlightStyle.define([
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment],
    color: "var(--lens-text-faint)",
    fontStyle: "italic",
  },
  {
    tag: [tags.keyword, tags.operatorKeyword, tags.modifier],
    color: "var(--lens-accent-hover)",
    fontWeight: "600",
  },
  {
    tag: [tags.name, tags.variableName, tags.propertyName],
    color: "var(--lens-text-secondary)",
  },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
    color: "var(--lens-syntax-function)",
  },
  {
    tag: [tags.definition(tags.name), tags.className, tags.typeName],
    color: "var(--lens-syntax-type)",
    fontWeight: "600",
  },
  {
    tag: [tags.string, tags.special(tags.string)],
    color: "var(--lens-syntax-string)",
  },
  {
    tag: [tags.number, tags.bool, tags.null],
    color: "var(--lens-syntax-number)",
  },
  {
    tag: [tags.regexp, tags.escape],
    color: "var(--lens-syntax-escape)",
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
    color: "var(--lens-accent-hover)",
    textDecoration: "none",
  },
  {
    tag: [tags.quote],
    color: "var(--lens-text-muted)",
  },
  {
    tag: [tags.atom, tags.meta, tags.punctuation, tags.separator],
    color: "var(--lens-text-muted)",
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
      ]),
      lineNumbers(),
      foldGutter(),
      drawSelection(),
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
  }, [editableCompartment, language]);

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
    applyingExternalContentRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: nextContents },
      });
    } finally {
      applyingExternalContentRef.current = false;
    }
    docRef.current = nextContents;
    onCursorChangeRef.current?.(cursorPosition(view));
  }, [contents]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: editableCompartment.reconfigure([
        EditorState.readOnly.of(!editable),
        EditorView.editable.of(editable),
      ]),
    });
  }, [editable, editableCompartment]);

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
