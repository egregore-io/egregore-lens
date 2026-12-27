import { useEffect, useMemo, useRef, useSyncExternalStore, type RefObject } from "react";
import { Compartment, EditorState, Text, Transaction, type Extension } from "@codemirror/state";
import { openSearchPanel } from "@codemirror/search";
import { defaultKeymap, history, historyKeymap, undo, undoDepth } from "@codemirror/commands";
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
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { lensCursorPosition } from "./core/cursor";
import {
  cachedLanguageSupport,
  languageForPath,
  loadLanguageSupport,
} from "./core/language";
import { lensCodeTheme, lensHighlightStyle } from "./core/theme";
import { editorFeatures } from "./features";
import { editorFindEnabled, editorMenuEnabled } from "./features/defaults";
import { EditorContextMenu } from "./features/menu";
import { commentOnSelectedLines, lineCommentsAvailable, lineCommentsBlocked, setLineComments, type LineComments, type LineRange } from "./features/lineComments";
import { VimMode, type VimRecovery } from "./features/vimMode";
import { compositionKeysStayWithTheIme } from "./features/composition";
import { goToPlace, readSeat, writeHere, type EditorSeat, type Place } from "./place";
import { effectiveVim } from "./vimSettings";
import { EDITOR_SCOPE_ATTRIBUTE } from "@/ui/workbench/overlays/afterEditorKeyHandled";
import {
  readExperimentalSettings,
  subscribeExperimentalSettings,
} from "@/stores/workbench/appChrome/experimentalSettings";

const readVimWanted = () => effectiveVim(readExperimentalSettings());

// What the editor says after a failed vim load (editing always keeps working).
const VIM_RECOVERY: Record<VimRecovery, string> = {
  reload: "Editing works as usual. Save your draft first, then reload Lens to try again.",
  restart:
    "Editing works as usual. Save your draft before anything else. Vim keys need this checkout's own verified install (never reinstall an install other sessions share); once it is in place, restart the dev server and reload Lens.",
};

function bufferAccess(path: string, editable: boolean, savePending: boolean): Extension {
  const writable = editable && !savePending;
  return [
    EditorState.readOnly.of(!writable),
    EditorView.editable.of(writable),
    EditorView.contentAttributes.of({ "aria-label": writable ? `Edit ${path}` : `View ${path}` }),
    // Pending writes keep their Vim adapter and marks. Only host refreshes
    // may change the buffer until the write settles.
    savePending ? EditorState.changeFilter.of(tr => Boolean(tr.annotation(Transaction.remote))) : [],
  ];
}

/** Another look than code, over the same text, keys, history and save. */
export type EditorLook = Readonly<{
  /** Read for the whole document, whichever look it has now. */
  language: Extension;
  look: Extension;
  /** Line numbers, folding marks and the current line, as code has them. */
  asCode: boolean;
}>;

const codeFrame: Extension = [lineNumbers(), foldGutter(), highlightActiveLine(), bracketMatching()];

export default function CodeMirrorViewer({
  contents,
  editable = false,
  savePending = false,
  dirty,
  onChange,
  onClose,
  onCursorChange,
  onFindReady,
  onUndoReady,
  onSave,
  onVimWrite,
  focusFrom,
  focusLine = null,
  path,
  look = null,
  takeFocus = 0,
  freshHistory = 0,
  seat,
  lineComments,
  onLineRangeComment,
}: {
  contents: string;
  editable?: boolean;
  savePending?: boolean;
  dirty?: boolean;
  /** Transfer focus when editing opens, only if the initiating control still has it. */
  focusFrom?: RefObject<HTMLElement | null>;
  /** Jump selection and scroll to a 1-based line number when requested. */
  focusLine?: { line: number; nonce: number } | null;
  onChange?: (contents: string) => void;
  onClose?: (force?: boolean) => void;
  onCursorChange?: (position: { line: number; column: number }) => void;
  onFindReady?: (find: (() => void) | null) => void;
  onUndoReady?: (handle: { undo: () => void; canUndo: () => boolean } | null) => void;
  onSave?: (contents: string) => void | boolean | Promise<void | boolean>;
  /** Hosts with a separate confirmed writer handle the whole Ex command. */
  onVimWrite?: (contents: string, closeAfter: boolean) => void | Promise<void>;
  path: string;
  look?: EditorLook | null;
  /** Each new number puts the cursor into the text. */
  takeFocus?: number;
  /** Each new number forgets the steps so far: what was discarded cannot be undone piece by piece. */
  freshHistory?: number;
  /** The place in this text, for an editor that comes after another view of it. */
  seat?: RefObject<EditorSeat>;
  /** Comment threads drawn on their lines, and why new ones are off now (absent: comments off). */
  lineComments?: LineComments;
  /** Comments on line ranges from the gutter or the selected text (`quote`): off while absent. */
  onLineRangeComment?: (range: LineRange, threadAliases?: readonly string[], quote?: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const docRef = useRef(contents);
  const dirtyPropRef = useRef(dirty);
  dirtyPropRef.current = dirty;
  const localDirtyRef = useRef(false);
  const savePendingRef = useRef(savePending);
  savePendingRef.current = savePending;
  const onChangeRef = useRef(onChange);
  const onCloseRef = useRef(onClose);
  const onCursorChangeRef = useRef(onCursorChange);
  const onSaveRef = useRef(onSave);
  const onVimWriteRef = useRef(onVimWrite);
  onVimWriteRef.current = onVimWrite;
  const onLineRangeCommentRef = useRef(onLineRangeComment);
  onLineRangeCommentRef.current = onLineRangeComment;
  const applyingExternalContentRef = useRef(false);
  const editableCompartment = useMemo(() => new Compartment(), []);
  const appearanceCompartment = useMemo(() => new Compartment(), []);
  const languageCompartment = useMemo(() => new Compartment(), []);
  const frameCompartment = useMemo(() => new Compartment(), []);
  const lookCompartment = useMemo(() => new Compartment(), []);
  const historyCompartment = useMemo(() => new Compartment(), []);
  const lookRef = useRef(look);
  lookRef.current = look;
  const languageEpochRef = useRef(0);
  /** The place another view of this text had, until this one is laid out. */
  const placeWanted = useRef<Place | null>(null);
  // The file's own line break. The editor always holds canonical lines;
  // this separator is applied only when text leaves it (onChange, save).
  const fileLineBreakRef = useRef("\n");
  const languageId = useMemo(() => languageForPath(path), [path]);
  // Vim: opt-in, loaded lazily; :w/:q/:q!/:wq/:x use this editor's own paths.
  const vimMode = useMemo(
    () =>
      new VimMode({
        write: (closeAfter) => {
          if (savePendingRef.current) return;
          const text = docRef.current;
          if (onVimWriteRef.current) {
            return onVimWriteRef.current(text, closeAfter);
          }
          const save = onSaveRef.current;
          if (!save) return;
          const view = viewRef.current;
          const finish = (saved: boolean | void) => {
            if (saved === false || viewRef.current !== view || docRef.current !== text) return;
            localDirtyRef.current = false;
            if (closeAfter) onCloseRef.current?.(false);
          };
          const result = save(text);
          if (typeof result === "object" && result !== null) return result.then(finish);
          finish(result);
        },
        close: (force?: boolean) => {
          if (!savePendingRef.current) onCloseRef.current?.(force);
        },
        isDirty: () => dirtyPropRef.current ?? localDirtyRef.current,
      }),
    [],
  );
  const vimWanted = useSyncExternalStore(subscribeExperimentalSettings, readVimWanted, readVimWanted);
  const vimStatus = useSyncExternalStore(vimMode.subscribe, vimMode.getStatus, vimMode.getStatus);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    onCursorChangeRef.current = onCursorChange;
  }, [onCursorChange]);

  useEffect(() => {
    onSaveRef.current = onSave;
  }, [onSave]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    localDirtyRef.current = false;
    // A new file starts with its own separator; only same-file refreshes inherit it.
    fileLineBreakRef.current = fileLineBreakFor(contents, "\n");
    const initialLanguage = lookRef.current?.language ?? cachedLanguageSupport(languageId);
    const extensions: Extension[] = [
      editableCompartment.of(bufferAccess(path, editable, savePending)),
      compositionKeysStayWithTheIme,
      appearanceCompartment.of(
        EditorView.darkTheme.of(document.documentElement.dataset.theme !== "light"),
      ),
      frameCompartment.of(lookRef.current && !lookRef.current.asCode ? [] : codeFrame),
      drawSelection(),
      historyCompartment.of(history()),
      // Vim first, so it can take keys (Ctrl-F page-forward in Normal mode)
      // before Find and the default keymap.
      vimMode.extension(),
      lookCompartment.of(lookRef.current?.look ?? []),
      ...editorFeatures({
        lineComments: {
          enabled: () => Boolean(onLineRangeCommentRef.current),
          onLineRangeComment: (range, alias, quote) => onLineRangeCommentRef.current?.(range, alias, quote),
        },
      }),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      indentOnInput(),
      syntaxHighlighting(lensHighlightStyle, { fallback: true }),
      lensCodeTheme,
      EditorView.lineWrapping,
      languageCompartment.of(initialLanguage ?? []),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !applyingExternalContentRef.current) {
          const next = serialize(update.state, fileLineBreakRef.current);
          docRef.current = next;
          localDirtyRef.current = true;
          onChangeRef.current?.(next);
        }
        if (update.selectionSet || update.docChanged) {
          onCursorChangeRef.current?.(lensCursorPosition(update.view.state));
        }
      }),
    ];
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      const save = onSaveRef.current;
      if (!save || event.key.toLowerCase() !== "s") return;
      if (!event.metaKey && !event.ctrlKey) return;
      event.preventDefault();
      localDirtyRef.current = false;
      save(docRef.current);
    };
    host.addEventListener("keydown", handleKeyDown);

    const held = seat?.current;
    const kept = held?.path === path ? held : null;
    const start = Text.of(splitLines(contents));
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: contents,
        extensions,
        ...(kept?.cursor ? { selection: { anchor: Math.min(kept.cursor, start.length) } } : {}),
      }),
    });
    viewRef.current = view;
    if (kept) {
      placeWanted.current = kept.top;
      kept.top = null;
      kept.read = () => readSeat(view);
    }
    const selectionAction = (event: Event) => {
      if (event.defaultPrevented || !view.hasFocus || view.state.selection.main.empty ||
          !lineCommentsAvailable(view) || lineCommentsBlocked(view.state)) return;
      if (event.type === "lens:can-comment" || commentOnSelectedLines(view)) event.preventDefault();
    };
    window.addEventListener("lens:can-comment", selectionAction);
    window.addEventListener("lens:comment-selection", selectionAction);
    docRef.current = contents;
    onCursorChangeRef.current?.(lensCursorPosition(view.state));
    vimMode.attach(view);
    if (editorFindEnabled) onFindReady?.(() => { openSearchPanel(view); });
    onUndoReady?.({
      undo: () => {
        undo(view);
      },
      canUndo: () => undoDepth(view.state) > 0,
    });

    const epoch = ++languageEpochRef.current;
    let cancelled = false;
    if (languageId !== "plain" && !initialLanguage) {
      void loadLanguageSupport(languageId)
        .then((extension) => {
          if (
            cancelled ||
            epoch !== languageEpochRef.current ||
            viewRef.current !== view ||
            !extension
          ) {
            return;
          }
          view.dispatch({
            effects: languageCompartment.reconfigure(extension),
          });
        })
        .catch(() => {
          // Graceful degradation: leave plain text rendering if grammar load fails.
        });
    }

    return () => {
      cancelled = true;
      languageEpochRef.current += 1;
      onFindReady?.(null);
      onUndoReady?.(null);
      host.removeEventListener("keydown", handleKeyDown);
      if (kept) kept.read = null;
      vimMode.detach(view);
      viewRef.current = null;
      window.removeEventListener("lens:can-comment", selectionAction);
      window.removeEventListener("lens:comment-selection", selectionAction);
      view.destroy();
    };
  }, [
    appearanceCompartment,
    editableCompartment,
    frameCompartment,
    historyCompartment,
    languageCompartment,
    lookCompartment,
    languageId,
    onFindReady,
    onUndoReady,
    path,
    vimMode,
  ]);

  // One text through every look: the cursor, the history and the place stay.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !look || lookCompartment.get(view.state) === look.look) return;
    const { top, cursor } = readSeat(view);
    view.dispatch({
      effects: [
        frameCompartment.reconfigure(look.asCode ? codeFrame : []),
        lookCompartment.reconfigure(look.look),
      ],
      // From a cell of a table the cursor goes on in the text.
      ...(cursor === view.state.selection.main.head ? {} : { selection: { anchor: cursor } }),
    });
    placeWanted.current = top;
  }, [frameCompartment, look, lookCompartment, path]);

  useEffect(() => {
    vimMode.setEditable(editable);
  }, [vimMode, editable]);

  useEffect(() => {
    vimMode.setEnabled(vimWanted);
  }, [vimMode, vimWanted]);

  useEffect(() => () => vimMode.destroy(), [vimMode]);

  // Opening the phone keyboard shrinks the pane without a keystroke.
  // Ask CodeMirror to reveal the existing caret in its next layout pass.
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport || !editable || savePending) return;
    let height = viewport.height;
    const revealCaret = () => {
      const shrinking = viewport.height < height;
      height = viewport.height;
      const view = viewRef.current;
      if (shrinking && viewport.scale <= 1.01 && view?.hasFocus &&
          view.dom.ownerDocument.documentElement.hasAttribute("data-lens-phone")) {
        view.dispatch({ scrollIntoView: true });
      }
    };
    viewport.addEventListener("resize", revealCaret);
    return () => viewport.removeEventListener("resize", revealCaret);
  }, [editable, savePending]);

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
    if (nextContents === docRef.current) return;
    const nextLineBreak = fileLineBreakFor(nextContents, fileLineBreakRef.current);
    fileLineBreakRef.current = nextLineBreak;
    if (serialize(view.state, nextLineBreak) === nextContents) {
      docRef.current = nextContents;
      return;
    }
    // An external refresh is not the user's edit: apply only the part that
    // differs, outside the undo history. The user's own earlier edits stay on
    // the stack (mapped through the refresh), so Undo removes them and never
    // brings back text the refresh replaced.
    //
    // Both sides are compared in document coordinates (canonical lines joined
    // with "\n", one position per line break, whatever the file's endings),
    // and the inserted part is passed as already-split lines.
    const change = externalDifference(view.state.doc.toString(), splitLines(nextContents).join("\n"));
    if (change.from === change.to && change.insert === "") {
      docRef.current = nextContents;
      return;
    }
    applyingExternalContentRef.current = true;
    try {
      view.dispatch({
        changes: { from: change.from, to: change.to, insert: Text.of(change.insert.split("\n")) },
        annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true)],
      });
    } finally {
      applyingExternalContentRef.current = false;
    }
    docRef.current = nextContents;
    onCursorChangeRef.current?.(lensCursorPosition(view.state));
  }, [contents]);

  const historySeen = useRef(freshHistory);
  useEffect(() => {
    const view = viewRef.current;
    if (historySeen.current === freshHistory) return;
    historySeen.current = freshHistory;
    view?.dispatch({ effects: historyCompartment.reconfigure([]) });
    view?.dispatch({ effects: historyCompartment.reconfigure(history()) });
  }, [freshHistory, historyCompartment]);

  // Threads go in as data; the view is never remounted for them.
  useEffect(() => {
    viewRef.current?.dispatch({ effects: setLineComments.of(lineComments ?? null) });
  }, [languageId, lineComments, path]);

  useEffect(() => {
    const view = viewRef.current;
    view?.dispatch({
      effects: editableCompartment.reconfigure(bufferAccess(path, editable, savePending)),
    });
    if (view && editable && !savePending) {
      const trigger = focusFrom?.current;
      if (trigger && trigger.ownerDocument.activeElement === trigger) view.focus();
    }
  }, [editable, editableCompartment, focusFrom, path, savePending]);

  // Only now is everything beside the text there or gone, and the lines have their width.
  useEffect(() => {
    const place = placeWanted.current;
    placeWanted.current = null;
    if (place !== null && viewRef.current) goToPlace(viewRef.current, place);
  });

  useEffect(() => {
    if (!takeFocus || !viewRef.current) return;
    if (seat) writeHere(viewRef.current);
    else viewRef.current.focus();
  }, [seat, takeFocus]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || !focusLine || focusLine.line < 1) return;
    const clamped = Math.min(focusLine.line, view.state.doc.lines);
    const info = view.state.doc.line(clamped);
    view.dispatch({
      selection: { anchor: info.from },
      effects: EditorView.scrollIntoView(info.from, { y: "center" }),
      annotations: [Transaction.addToHistory.of(false)],
    });
    onCursorChangeRef.current?.(lensCursorPosition(view.state));
  }, [focusLine?.line, focusLine?.nonce, path]);

  return (
    <>
      <EditorContextMenu
        editable={editable && !savePending}
        enabled={editorMenuEnabled}
        findEnabled={editorFindEnabled}
        getLineBreak={() => fileLineBreakRef.current}
        getView={() => viewRef.current}
      >
        <div
          className="code-editor-viewer"
          ref={hostRef}
          {...{ [EDITOR_SCOPE_ATTRIBUTE]: "" }}
        />
      </EditorContextMenu>
      {vimStatus.kind === "failed" ? (
        // Local to this editor: ordinary editing keeps working.
        <div className="code-editor-vim-status" role="alert">
          <span>Vim keys couldn&apos;t load: {vimStatus.reason}</span> <span>{VIM_RECOVERY[vimStatus.recovery]}</span>
        </div>
      ) : null}
    </>
  );
}

// The text as the file holds it: the editor's canonical lines joined with the
// file's own line break. Every edit, command, paste and Undo works on
// canonical lines, so no built-in command can leave a stray break inside a
// line; the separator only matters on the way out.
function serialize(state: EditorState, lineBreak: string): string {
  return state.doc.sliceString(0, state.doc.length, lineBreak);
}

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

// The line break to write back: the file's own when it uses one kind only
// (CRLF, CR or LF). Text with no line break keeps the previous kind, so a file
// that is briefly one line does not lose its endings. Text that mixes kinds is
// written with LF, as before (preserving mixed endings is a separate change).
function fileLineBreakFor(text: string, previous: string): string {
  const crlf = /\r\n/.test(text);
  const lf = /(^|[^\r])\n/.test(text);
  const cr = /\r(?!\n)/.test(text);
  if (!crlf && !lf && !cr) return previous;
  if (crlf && !lf && !cr) return "\r\n";
  if (cr && !lf && !crlf) return "\r";
  return "\n";
}

// The smallest single replacement that turns `current` into `next`: the
// common prefix and suffix stay untouched. Bounds never split a UTF-16
// surrogate pair.
//
// Limit: it is ONE span. When a refresh changes text on both sides of
// unchanged text the user edited, that edit lies inside the replaced span, so
// its undo history can be lost. Undo is not guaranteed across a refresh with
// several separate changes.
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
