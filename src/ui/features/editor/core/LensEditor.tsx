import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { EditorView, drawSelection, highlightActiveLine, lineNumbers } from "@codemirror/view";
import { defaultKeymap, historyKeymap } from "@codemirror/commands";
import { keymap } from "@codemirror/view";
import { search, searchKeymap } from "@codemirror/search";
import { syntaxHighlighting } from "@codemirror/language";
import { compartments } from "./compartments";
import { validateTextCommands } from "./commands";
import { documentInternals } from "./document";
import { buildDeclaredKeymap, detectKeyPlatform, validateKeyBindings } from "./keys";
import { marksAtPosition, marksStateField } from "./marks";
import { lensCodeTheme, lensHighlightStyle } from "./theme";
import type { EditorViewProps } from "./types";

/**
 * Committed-owner editor view host (C42).
 * - Creates and attaches EditorView strictly in useLayoutEffect (never during render).
 * - Maintains a permanent, semantically neutral inner `div` mount (N-5: no tabindex, no role).
 * - Reconfigures presentation/keys/commands live via compartments without rebuilding the view (P6).
 * - Renders inert status lines for disposed or already-attached documents.
 */
export function LensEditor(props: EditorViewProps) {
  const {
    document: docHandle,
    presentation,
    keys,
    textCommands,
    onKeyCommand,
    autoFocus = false,
  } = props;

  const hostRef = useRef<HTMLDivElement | null>(null);
  const mountRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const viewGenRef = useRef<number>(0);
  const onKeyCommandRef = useRef(onKeyCommand);
  onKeyCommandRef.current = onKeyCommand;

  const [statusMessage, setStatusMessage] = useState<string | null>(() => {
    const internals = documentInternals(docHandle);
    const st = internals.attachState();
    if (st === "disposed") return "This document was closed.";
    if (st === "attached") return "This document is already open in another editor.";
    return null;
  });
  const [liveHint, setLiveHint] = useState<string>("");

  // Attach/detach EditorView in layout effect (committed ownership, StrictMode-safe).
  useLayoutEffect(() => {
    const internals = documentInternals(docHandle);
    const mount = mountRef.current;
    if (!mount) return;

    const attachState = internals.attachState();
    if (attachState === "disposed") {
      setStatusMessage("This document was closed.");
      return;
    }
    if (attachState === "attached") {
      setStatusMessage("This document is already open in another editor.");
      return;
    }

    setStatusMessage(null);
    const view = new EditorView({
      state: internals.currentState(),
      parent: mount,
      dispatchTransactions(trs, targetView) {
        targetView.update(trs);
      },
    });

    const attached = internals.attach(view);
    if (!attached.attached) {
      view.destroy();
      setStatusMessage(
        internals.attachState() === "disposed"
          ? "This document was closed."
          : "This document is already open in another editor.",
      );
      return;
    }

    const myGen = internals.viewGeneration();
    viewRef.current = view;
    viewGenRef.current = myGen;

    const viewExtensions = [
      lensCodeTheme,
      syntaxHighlighting(lensHighlightStyle),
      drawSelection(),
      EditorView.contentAttributes.of({
        spellcheck: "false",
        "aria-label": presentation.ariaLabel,
      }),
      EditorView.updateListener.of((update) => {
        internals.onViewUpdate(update);
        if (update.selectionSet || update.docChanged) {
          const head = update.state.selection.main.head;
          const layers = update.state.field(marksStateField).layers;
          const hit = marksAtPosition(layers, head).find((m) => m.hint);
          setLiveHint(hit?.hint ?? "");
        }
      }),
      EditorView.domEventHandlers({
        blur: () => {
          internals.deliver("blur");
          return false;
        },
      }),
      compartments.editable.of(EditorView.editable.of(!docHandle.state().readOnly)),
      compartments.appearance.of([
        presentation.lineNumbers ? lineNumbers() : [],
        presentation.activeLine ? highlightActiveLine() : [],
      ]),
      compartments.wrap.of(presentation.wrap ? EditorView.lineWrapping : []),
      compartments.search.of(presentation.search !== false ? search() : []),
      compartments.keys.of([
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              internals.requestSave();
              return true;
            },
          },
          ...(presentation.search !== false ? searchKeymap : []),
          ...defaultKeymap,
          ...historyKeymap,
        ]),
      ]),
    ];

    view.dispatch({
      effects: [
        compartments.view.reconfigure(viewExtensions),
        ...(attached.scroll ? [attached.scroll] : []),
      ],
    });
    internals.setSearchEnabled(myGen, presentation.search !== false);

    if (autoFocus) {
      view.focus();
    }

    const unsubscribeDispose = internals.onDisposed(() => {
      setStatusMessage("This document was closed.");
    });

    return () => {
      unsubscribeDispose();
      viewRef.current = null;
      viewGenRef.current = 0;
      internals.detach(view);
      view.destroy();
    };
  }, [docHandle]);

  // Live reconfiguration of presentation, keys, and textCommands without rebuilding view (P6).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const internals = documentInternals(docHandle);
    const myGen = viewGenRef.current;
    if (!internals.isViewCurrent(myGen)) return;

    const validatedCommands = validateTextCommands(textCommands);
    internals.setTextCommands(myGen, validatedCommands);
    internals.setSearchEnabled(myGen, presentation.search !== false);

    const validatedKeys = validateKeyBindings(keys, detectKeyPlatform());
    const declaredKeyExt = buildDeclaredKeymap(validatedKeys, (command) => {
      internals.fence(
        "onKeyCommand",
        () => internals.isViewCurrent(myGen),
        onKeyCommandRef.current,
        Object.freeze({
          documentId: docHandle.id,
          version: docHandle.state().version,
          command,
        }),
      );
    });

    view.dispatch({
      effects: [
        compartments.appearance.reconfigure([
          presentation.lineNumbers ? lineNumbers() : [],
          presentation.activeLine ? highlightActiveLine() : [],
        ]),
        compartments.wrap.reconfigure(presentation.wrap ? EditorView.lineWrapping : []),
        compartments.search.reconfigure(presentation.search !== false ? search() : []),
        compartments.keys.reconfigure([
          declaredKeyExt,
          keymap.of([
            {
              key: "Mod-s",
              run: () => {
                internals.requestSave();
                return true;
              },
            },
            ...(presentation.search !== false ? searchKeymap : []),
            ...defaultKeymap,
            ...historyKeymap,
          ]),
        ]),
      ],
    });
  }, [
    docHandle,
    presentation.lineNumbers,
    presentation.activeLine,
    presentation.wrap,
    presentation.search,
    keys,
    textCommands,
  ]);

  return (
    <div ref={hostRef} data-lens-editor-scope="" className="lens-editor-host">
      {statusMessage ? (
        <div role="status" className="lens-editor-status">
          {statusMessage}
        </div>
      ) : null}
      {/* Permanent neutral inner div mount (N-5): no tabindex, no role. */}
      <div ref={mountRef} style={statusMessage ? { display: "none" } : undefined} />
      <div role="status" aria-live="polite" className="sr-only">
        {liveHint}
      </div>
    </div>
  );
}
