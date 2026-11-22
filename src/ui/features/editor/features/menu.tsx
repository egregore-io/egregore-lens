import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { EditorSelection, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { selectAll } from "@codemirror/commands";
import { openSearchPanel } from "@codemirror/search";
import { toast } from "@/stores/toasts";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/ui/design/primitives/overlays/ContextMenu";

// The editor's right-click menu: Lens's own context menu primitive around the
// editor, with items that call the editor's commands. It owns no document,
// history or save; Cut and Paste are ordinary editor transactions (so they
// reach onChange, save and Undo like typing), and the clipboard is used only
// from the user's explicit choice of an item.
//
// Every action is checked against what the user right-clicked: the same live
// view, the same document and the same selection (a counter that moves on
// every selection or text change, so away-and-back is a change). It is checked
// when the item is chosen and again before a late edit, so nothing reaches a
// switched, changed, retargeted or unmounted editor.

// Counts transactions that set the selection or change the text.
const selectionGeneration = StateField.define<number>({
  create: () => 0,
  update: (value, transaction) => (transaction.selection || transaction.docChanged ? value + 1 : value),
});

// Only the editing surface gets this menu. A right-click elsewhere in the
// editor (the Find panel's fields) never reaches the menu trigger, so it keeps
// the native menu and the fields' own editing actions.
const editingSurfaceOnly = ViewPlugin.fromClass(
  class {
    constructor(readonly view: EditorView) {
      view.dom.addEventListener("contextmenu", this.onContextMenu);
    }
    onContextMenu = (event: Event) => {
      if (!this.view.scrollDOM.contains(event.target as Node)) event.stopPropagation();
    };
    destroy() {
      this.view.dom.removeEventListener("contextmenu", this.onContextMenu);
    }
  },
);

export function menuFeature(): Extension {
  return [selectionGeneration, editingSurfaceOnly];
}

type Capture = {
  view: EditorView;
  doc: Text;
  generation: number;
  editable: boolean;
  hasSelection: boolean;
};

type Clipboard = { readText(): Promise<string>; writeText(text: string): Promise<void> };

// Keyboard-opened menus are re-sent from the caret; those copies are marked so
// they open the menu without moving the caret.
const fromCaret = new WeakSet<Event>();

export function EditorContextMenu({
  children,
  enabled,
  getView,
  getLineBreak,
}: {
  children: ReactNode;
  enabled: boolean;
  getView: () => EditorView | null;
  getLineBreak: () => string;
}) {
  const [capture, setCapture] = useState<Capture | null>(null);
  const captureRef = useRef<Capture | null>(null);
  const afterClose = useRef<"find" | "editor" | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  if (!enabled) return <>{children}</>;

  const clipboard = systemClipboard();
  const isCurrent = (taken: Capture | null): taken is Capture =>
    taken !== null &&
    mounted.current &&
    getView() === taken.view &&
    taken.view.state.doc === taken.doc &&
    taken.view.state.field(selectionGeneration, false) === taken.generation;

  const onContextMenu = (event: MouseEvent) => {
    const view = getView();
    if (!view) return;
    const native = event.nativeEvent;
    if (event.button !== 2 && !fromCaret.has(native)) {
      // Opened from the keyboard: anchor at the caret, not at the event's
      // synthetic coordinates, and keep the selection.
      const caret = view.coordsAtPos(view.state.selection.main.head);
      if (caret) {
        event.preventDefault();
        event.stopPropagation();
        const again = new window.MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: caret.left,
          clientY: caret.bottom,
        });
        fromCaret.add(again);
        view.contentDOM.dispatchEvent(again);
        return;
      }
    } else if (!fromCaret.has(native)) {
      placeCaret(view, event.clientX, event.clientY);
    }
    const generation = view.state.field(selectionGeneration, false);
    const taken =
      generation === undefined
        ? null
        : {
            view,
            doc: view.state.doc,
            generation,
            editable: !view.state.readOnly,
            hasSelection: view.state.selection.ranges.some((range) => !range.empty),
          };
    captureRef.current = taken;
    setCapture(taken);
  };

  const copyText = (taken: Capture) => {
    const lineBreak = getLineBreak();
    const { state } = taken.view;
    return state.selection.ranges
      .filter((range) => !range.empty)
      .map((range) => state.doc.sliceString(range.from, range.to, lineBreak))
      .join(lineBreak);
  };

  const copy = async (taken: Capture) => {
    try {
      await clipboard!.writeText(copyText(taken));
    } catch {
      refused("copy");
    }
  };

  const cut = async (taken: Capture) => {
    try {
      await clipboard!.writeText(copyText(taken));
    } catch {
      refused("cut");
      return;
    }
    if (!isCurrent(taken) || taken.view.state.readOnly) return;
    const { view } = taken;
    view.dispatch(
      view.state.changeByRange((range) =>
        range.empty ? { range } : { changes: { from: range.from, to: range.to }, range: EditorSelection.cursor(range.from) },
      ),
      { userEvent: "delete.cut", scrollIntoView: true },
    );
  };

  const paste = async (taken: Capture) => {
    let text: unknown;
    try {
      text = await clipboard!.readText();
    } catch {
      refused("paste");
      return;
    }
    if (typeof text !== "string" || text === "") return;
    if (!isCurrent(taken) || taken.view.state.readOnly) return;
    const { view } = taken;
    view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
  };

  // Runs the chosen item only if it still applies to what was right-clicked.
  const pick = (action: (taken: Capture) => void | Promise<void>, focus: "find" | "editor" = "editor") => () => {
    const taken = captureRef.current;
    afterClose.current = focus;
    if (!isCurrent(taken)) return;
    void action(taken);
  };

  const ready = isCurrent(capture) ? capture : null;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild onContextMenu={onContextMenu}>
        {children}
      </ContextMenuTrigger>
      <ContextMenuContent
        onCloseAutoFocus={(event) => {
          // Focus goes where the chosen item wants it (Find keeps its query),
          // or back to the editor; never away from something the user focused.
          event.preventDefault();
          const focus = afterClose.current ?? "editor";
          afterClose.current = null;
          const taken = captureRef.current;
          if (!isCurrent(taken)) return;
          if (focus === "find") {
            openSearchPanel(taken.view);
            return;
          }
          const active = document.activeElement;
          if (!active || active === document.body || taken.view.dom.contains(active)) taken.view.focus();
        }}
      >
        <ContextMenuItem
          disabled={!ready || !ready.editable || !ready.hasSelection || !clipboard}
          onSelect={pick(cut)}
        >
          Cut
        </ContextMenuItem>
        <ContextMenuItem disabled={!ready || !ready.hasSelection || !clipboard} onSelect={pick(copy)}>
          Copy
        </ContextMenuItem>
        <ContextMenuItem disabled={!ready || !ready.editable || !clipboard} onSelect={pick(paste)}>
          Paste
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem disabled={!ready} onSelect={pick((taken) => void selectAll(taken.view))}>
          Select all
        </ContextMenuItem>
        <ContextMenuItem disabled={!ready} onSelect={pick(() => {}, "find")}>
          Find
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function systemClipboard(): Clipboard | null {
  return typeof navigator !== "undefined" && navigator.clipboard ? navigator.clipboard : null;
}

function refused(action: "copy" | "cut" | "paste") {
  toast({ kind: "error", message: `Couldn't ${action}: the clipboard refused access.` });
}

// A right-click outside the selection moves the caret there, as in other
// editors; inside it keeps the selection for Cut or Copy.
function placeCaret(view: EditorView, x: number, y: number) {
  let pos: number | null = null;
  try {
    pos = view.posAtCoords({ x, y });
  } catch {
    pos = null;
  }
  if (pos === null) return;
  const at = pos;
  const inside = view.state.selection.ranges.some((range) => at >= range.from && at <= range.to);
  if (!inside) view.dispatch({ selection: EditorSelection.cursor(at) });
}
