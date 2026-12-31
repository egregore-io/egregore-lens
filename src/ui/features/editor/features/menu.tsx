import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { EditorSelection, StateField, type Extension, type Text } from "@codemirror/state";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { selectAll } from "@codemirror/commands";
import { openSearchPanel } from "@codemirror/search";
import { toast } from "@/stores/toasts";
import { commentOnSelectedLines, lineCommentsAvailable, lineCommentsBlocked } from "./lineComments";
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
  hasSelection: boolean;
};

type Clipboard = { readText(): Promise<string>; writeText(text: string): Promise<void> };

// Keyboard-opened menus are re-sent from the caret; those copies are marked so
// they open the menu without moving the caret.
const fromCaret = new WeakSet<Event>();

export function EditorContextMenu({
  children,
  editable,
  enabled,
  findEnabled,
  getView,
  getLineBreak,
}: {
  children: ReactNode;
  editable: boolean;
  enabled: boolean;
  findEnabled: boolean;
  getView: () => EditorView | null;
  getLineBreak: () => string;
}) {
  // The capture of the right-click that opened the menu now. It exists only
  // between that right-click and the menu closing, so a menu opened any other
  // way (a touch long-press anywhere) has no capture and shows no items.
  const [capture, setCapture] = useState<Capture | null>(null);
  const captureRef = useRef<Capture | null>(null);
  // Where focus should go once the menu has closed, and the capture it is for.
  const closing = useRef<{ focus: "find" | "editor"; taken: Capture; windowLeft: boolean } | null>(null);
  const blurWatch = useRef<{ onBlur: () => void; timer: ReturnType<typeof setTimeout> } | null>(null);
  const mounted = useRef(true);
  const editableRef = useRef(editable);
  editableRef.current = editable;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const watch = blurWatch.current;
      if (watch) {
        blurWatch.current = null;
        clearTimeout(watch.timer);
        window.removeEventListener("blur", watch.onBlur);
      }
    };
  }, []);

  if (!enabled) return <>{children}</>;

  const clipboard = systemClipboard();
  // The same live editor the user right-clicked.
  const ownerLive = (taken: Capture) => mounted.current && getView() === taken.view;
  // ...and it still holds the same text and selection.
  const isCurrent = (taken: Capture | null): taken is Capture =>
    taken !== null &&
    ownerLive(taken) &&
    taken.view.state.doc === taken.doc &&
    taken.view.state.field(selectionGeneration, false) === taken.generation;
  const canEdit = (taken: Capture) => editableRef.current && !taken.view.state.readOnly;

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
            hasSelection: view.state.selection.ranges.some((range) => !range.empty),
          };
    captureRef.current = taken;
    setCapture(taken);
  };

  // Remembers where focus goes after closing, and whether the window was left
  // in the meantime (then focus is not taken back).
  const planFocus = (focus: "find" | "editor", taken: Capture) => {
    const plan = { focus, taken, windowLeft: !document.hasFocus() };
    const onBlur = () => {
      plan.windowLeft = true;
    };
    const previous = blurWatch.current;
    if (previous) {
      clearTimeout(previous.timer);
      window.removeEventListener("blur", previous.onBlur);
    }
    window.addEventListener("blur", onBlur, { once: true });
    const timer = setTimeout(() => {
      if (blurWatch.current?.onBlur === onBlur) blurWatch.current = null;
      window.removeEventListener("blur", onBlur);
    }, 1000);
    blurWatch.current = { onBlur, timer };
    closing.current = plan;
  };

  const copyText = (taken: Capture) => {
    const lineBreak = getLineBreak();
    const { state } = taken.view;
    return state.selection.ranges
      .filter((range) => !range.empty)
      .map((range) => state.doc.sliceString(range.from, range.to, lineBreak))
      .join(lineBreak);
  };

  const refused = (taken: Capture, action: "copy" | "cut" | "paste") => {
    // Reported only for the editor that asked, while it is still live.
    if (!ownerLive(taken)) return;
    toast({ kind: "error", message: `Couldn't ${action}: the clipboard refused access.` });
  };

  const copy = async (taken: Capture) => {
    try {
      await clipboard!.writeText(copyText(taken));
    } catch {
      refused(taken, "copy");
    }
  };

  const cut = async (taken: Capture) => {
    try {
      await clipboard!.writeText(copyText(taken));
    } catch {
      refused(taken, "cut");
      return;
    }
    if (!isCurrent(taken) || !canEdit(taken)) return;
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
      refused(taken, "paste");
      return;
    }
    if (typeof text !== "string" || text === "") return;
    if (!isCurrent(taken) || !canEdit(taken)) return;
    const { view } = taken;
    view.dispatch(view.state.replaceSelection(text), { userEvent: "input.paste", scrollIntoView: true });
  };

  // Runs the chosen item only if it still applies to what was right-clicked
  // (and, for Cut and Paste, only while the editor is editable: checked before
  // the clipboard is touched, and again before the text changes).
  const pick =
    (action: (taken: Capture) => void | Promise<void>, options: { focus?: "find" | "editor"; edits?: boolean } = {}) =>
    () => {
      const taken = captureRef.current;
      if (!isCurrent(taken)) return;
      planFocus(options.focus ?? "editor", taken);
      if (options.edits && !canEdit(taken)) return;
      void action(taken);
    };

  const ready = isCurrent(capture) ? capture : null;
  const editNow = ready !== null && editable && !ready.view.state.readOnly;
  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (open) return;
        const taken = captureRef.current;
        if (taken && !closing.current && isCurrent(taken)) planFocus("editor", taken);
        captureRef.current = null;
        setCapture(null);
      }}
    >
      <ContextMenuTrigger asChild onContextMenu={onContextMenu}>
        {children}
      </ContextMenuTrigger>
      {ready ? (
        <ContextMenuContent
          onCloseAutoFocus={(event) => {
            // Focus goes where the chosen item wants it (Find keeps its query)
            // or back to the editor: only for the same live editor, only if
            // the window was not left, and never away from somewhere else the
            // user put focus.
            event.preventDefault();
            const plan = closing.current;
            closing.current = null;
            if (!plan || !ownerLive(plan.taken) || plan.windowLeft) return;
            const active = document.activeElement;
            // Only the editing surface counts as the editor's own focus; a
            // panel control the user focused (the Find query) is theirs.
            const unclaimed = !active || active === document.body || plan.taken.view.contentDOM.contains(active);
            if (!unclaimed) return;
            if (plan.focus === "find") openSearchPanel(plan.taken.view);
            else plan.taken.view.focus();
          }}
        >
          <ContextMenuItem
            disabled={!editNow || !ready.hasSelection || !clipboard}
            onSelect={pick(cut, { edits: true })}
          >
            Cut
          </ContextMenuItem>
          <ContextMenuItem disabled={!ready.hasSelection || !clipboard} onSelect={pick(copy)}>
            Copy
          </ContextMenuItem>
          <ContextMenuItem disabled={!editNow || !clipboard} onSelect={pick(paste, { edits: true })}>
            Paste
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={pick((taken) => void selectAll(taken.view))}>Select all</ContextMenuItem>
          {findEnabled ? (
            <ContextMenuItem onSelect={pick(() => {}, { focus: "find" })}>Find</ContextMenuItem>
          ) : null}
          {lineCommentsAvailable(ready.view) ? (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                disabled={lineCommentsBlocked(ready.view.state) !== null}
                title={lineCommentsBlocked(ready.view.state) ?? undefined}
                onSelect={pick((taken) => void commentOnSelectedLines(taken.view))}
              >
                Comment on lines
              </ContextMenuItem>
            </>
          ) : null}
        </ContextMenuContent>
      ) : null}
    </ContextMenu>
  );
}

function systemClipboard(): Clipboard | null {
  return typeof navigator !== "undefined" && navigator.clipboard ? navigator.clipboard : null;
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
