import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import {
  Pin,
  PinOff,
  AlignCenter,
  AlignLeft,
  Image as ImageIcon,
  MoreHorizontal,
  Redo2,
  Square,
  Trash2,
  Type,
  Undo2,
} from "lucide-react";
import {
  FONT_SIZE_STEP_PT,
  MAX_FONT_SIZE_PT,
  MIN_FONT_SIZE_PT,
  SLIDE_SWATCHES,
  isTextEditableElement,
  resolveActiveSwatchIndex,
  swatchWireColor,
  type SlideElement,
} from "./types";

export type SlideEditToolbarProps = {
  pinned: boolean;
  onTogglePin: () => void;
  selectedElement: SlideElement | null;
  canUndo: boolean;
  canRedo: boolean;
  busy: boolean;
  overflowOpen: boolean;
  overflowTriggerRef?: RefObject<HTMLButtonElement>;
  onMenuKeyDown?: (ev: ReactKeyboardEvent<HTMLDivElement>) => void;
  onToggleOverflow: () => void;
  onCloseOverflow: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onInsertTextbox: () => void;
  onInsertShape: () => void;
  onInsertImage: () => void;
  onStyleChange: (patch: {
    fontSizePt?: number;
    bold?: boolean;
    italic?: boolean;
    align?: "left" | "center";
    color?: string;
  }) => void;
  onDeleteElement: () => void;
};

export function SlideEditToolbar({
  pinned,
  onTogglePin,
  selectedElement,
  canUndo,
  canRedo,
  busy,
  overflowOpen,
  overflowTriggerRef,
  onMenuKeyDown,
  onToggleOverflow,
  onCloseOverflow,
  onUndo,
  onRedo,
  onInsertTextbox,
  onInsertShape,
  onInsertImage,
  onStyleChange,
  onDeleteElement,
}: SlideEditToolbarProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!overflowOpen) return;
    const menu = menuRef.current;
    if (!menu) return;
    const first = menu.querySelector<HTMLButtonElement>(
      '[role="menuitem"]:not(:disabled), .sl-swatch:not(:disabled)',
    );
    first?.focus();
  }, [overflowOpen]);

  const textEditable = isTextEditableElement(selectedElement);
  const currentFontSize =
    textEditable && typeof selectedElement?.fontSizePt === "number"
      ? Math.round(selectedElement.fontSizePt)
      : textEditable
        ? selectedElement?.kind === "title"
          ? 26
          : 16
        : null;
  const isBold = Boolean(textEditable && selectedElement?.bold);
  const isItalic = Boolean(textEditable && selectedElement?.italic);
  const currentAlign = (selectedElement?.align ?? "left").toLowerCase();
  const activeSwatchIdx = textEditable
    ? resolveActiveSwatchIndex(selectedElement?.color)
    : -1;

  const decreaseFontSize = () => {
    if (!textEditable || currentFontSize === null) return;
    const next = Math.max(MIN_FONT_SIZE_PT, currentFontSize - FONT_SIZE_STEP_PT);
    onStyleChange({ fontSizePt: next });
  };

  const increaseFontSize = () => {
    if (!textEditable || currentFontSize === null) return;
    const next = Math.min(MAX_FONT_SIZE_PT, currentFontSize + FONT_SIZE_STEP_PT);
    onStyleChange({ fontSizePt: next });
  };

  const pickSwatch = (swatchIndex: number) => {
    const swatch = SLIDE_SWATCHES[swatchIndex];
    if (!swatch || !textEditable) return;
    onStyleChange({ color: swatchWireColor(swatch) });
    onCloseOverflow();
  };

  return (
    <div
      className="sl-edit-toolbar"
      role="toolbar"
      aria-label="Slide editing tools"
      data-testid="slides-edit-toolbar"
    >
      <div className="sl-tb-grp">
        <button
          type="button"
          className="sl-tb-btn"
          title="Undo (Ctrl+Z)"
          aria-label="Undo"
          disabled={busy || !canUndo}
          onClick={onUndo}
        >
          <Undo2 size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="sl-tb-btn"
          title="Redo (Ctrl+Y)"
          aria-label="Redo"
          disabled={busy || !canRedo}
          onClick={onRedo}
        >
          <Redo2 size={14} aria-hidden="true" />
        </button>
      </div>

      <span className="sl-tb-div" aria-hidden="true" />

      <div className="sl-tb-grp">
        <button
          type="button"
          className="sl-tb-btn"
          title="Insert text box"
          aria-label="Insert text box"
          disabled={busy}
          onClick={onInsertTextbox}
        >
          <Type size={14} aria-hidden="true" />
          <span className="sl-tb-lbl-opt">Text</span>
        </button>
        <button
          type="button"
          className="sl-tb-btn"
          title="Insert shape"
          aria-label="Insert shape"
          disabled={busy}
          onClick={onInsertShape}
        >
          <Square size={14} aria-hidden="true" />
          <span className="sl-tb-lbl-opt">Shape</span>
        </button>
        <button
          type="button"
          className="sl-tb-btn sl-tb-secondary"
          title="Insert image"
          aria-label="Insert image"
          disabled={busy}
          onClick={onInsertImage}
        >
          <ImageIcon size={14} aria-hidden="true" />
          <span>Image</span>
        </button>
      </div>

      <span className="sl-tb-div" aria-hidden="true" />

      <div className="sl-tb-grp" role="group" aria-label="Selected element formatting">
        <button
          type="button"
          className="sl-tb-btn"
          title="Decrease font size"
          aria-label="Decrease font size"
          disabled={busy || !textEditable}
          onClick={decreaseFontSize}
        >
          −
        </button>
        <span className="sl-size-readout" data-testid="slides-font-size">
          {currentFontSize !== null ? `${currentFontSize}pt` : "—"}
        </span>
        <button
          type="button"
          className="sl-tb-btn"
          title="Increase font size"
          aria-label="Increase font size"
          disabled={busy || !textEditable}
          onClick={increaseFontSize}
        >
          +
        </button>

        <button
          type="button"
          className="sl-tb-btn"
          title="Bold"
          aria-label="Bold"
          aria-pressed={isBold}
          disabled={busy || !textEditable}
          onClick={() => onStyleChange({ bold: !isBold })}
        >
          <strong>B</strong>
        </button>
        <button
          type="button"
          className="sl-tb-btn"
          title="Italic"
          aria-label="Italic"
          aria-pressed={isItalic}
          disabled={busy || !textEditable}
          onClick={() => onStyleChange({ italic: !isItalic })}
        >
          <em>I</em>
        </button>

        <button
          type="button"
          className="sl-tb-btn sl-tb-secondary"
          title="Align left"
          aria-label="Align left"
          aria-pressed={textEditable && currentAlign === "left"}
          disabled={busy || !textEditable}
          onClick={() => onStyleChange({ align: "left" })}
        >
          <AlignLeft size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="sl-tb-btn sl-tb-secondary"
          title="Align center"
          aria-label="Align center"
          aria-pressed={textEditable && currentAlign === "center"}
          disabled={busy || !textEditable}
          onClick={() => onStyleChange({ align: "center" })}
        >
          <AlignCenter size={14} aria-hidden="true" />
        </button>

        <div className="sl-swatches sl-tb-secondary" role="group" aria-label="Text color">
          {SLIDE_SWATCHES.map((swatch) => (
            <button
              key={swatch.index}
              type="button"
              className={
                activeSwatchIdx === swatch.index
                  ? `sl-swatch ${swatch.className} is-active`
                  : `sl-swatch ${swatch.className}`
              }
              title={swatch.label}
              aria-label={swatch.label}
              aria-pressed={activeSwatchIdx === swatch.index}
              disabled={busy || !textEditable}
              onClick={() => pickSwatch(swatch.index)}
            />
          ))}
        </div>
      </div>

      <span className="sl-tb-spacer" aria-hidden="true" />

      <div className="sl-tb-more-wrap">
        <button
          ref={overflowTriggerRef}
          type="button"
          className="sl-tb-btn"
          aria-label="More formatting options"
          aria-haspopup="menu"
          aria-expanded={overflowOpen}
          title="Alignment, colors & image"
          onClick={(ev) => {
            ev.stopPropagation();
            onToggleOverflow();
          }}
        >
          <MoreHorizontal size={14} aria-hidden="true" />
        </button>
        {overflowOpen ? (
          <div
            ref={menuRef}
            className="sl-pop"
            role="menu"
            aria-label="More formatting options"
            data-testid="slides-toolbar-overflow"
            onClick={(ev) => ev.stopPropagation()}
            onKeyDown={onMenuKeyDown}
          >
            <button
              type="button"
              className="sl-pop-item"
              role="menuitem"
              disabled={busy}
              onClick={() => {
                onCloseOverflow();
                onInsertImage();
              }}
            >
              <span>Insert image…</span>
            </button>
            <div className="sl-pop-sep" />
            <span className="sl-pop-lbl">Alignment</span>
            <button
              type="button"
              className={
                textEditable && currentAlign === "left"
                  ? "sl-pop-item is-active"
                  : "sl-pop-item"
              }
              role="menuitem"
              disabled={busy || !textEditable}
              onClick={() => {
                onStyleChange({ align: "left" });
                onCloseOverflow();
              }}
            >
              <span>Align left</span>
            </button>
            <button
              type="button"
              className={
                textEditable && currentAlign === "center"
                  ? "sl-pop-item is-active"
                  : "sl-pop-item"
              }
              role="menuitem"
              disabled={busy || !textEditable}
              onClick={() => {
                onStyleChange({ align: "center" });
                onCloseOverflow();
              }}
            >
              <span>Align center</span>
            </button>
            <div className="sl-pop-sep" />
            <span className="sl-pop-lbl">Text color</span>
            <div className="sl-pop-swatches">
              {SLIDE_SWATCHES.map((swatch) => (
                <button
                  key={swatch.index}
                  type="button"
                  className={
                    activeSwatchIdx === swatch.index
                      ? `sl-swatch ${swatch.className} is-active`
                      : `sl-swatch ${swatch.className}`
                  }
                  title={swatch.label}
                  aria-label={`${swatch.label} (overflow)`}
                  disabled={busy || !textEditable}
                  onClick={() => pickSwatch(swatch.index)}
                />
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <button
        type="button"
        className="sl-tb-btn is-danger"
        title="Delete selected element"
        aria-label="Delete selected element"
        disabled={busy || !selectedElement}
        onClick={onDeleteElement}
      >
        <Trash2 size={14} aria-hidden="true" />
        <span className="sl-hide-narrow">Delete</span>
      </button>
      <button
        type="button"
        className="sl-tb-btn"
        aria-label="Pin slide tools"
        aria-pressed={pinned}
        title={pinned ? "Unpin slide tools" : "Pin slide tools"}
        onClick={onTogglePin}
      >
        {pinned ? <PinOff size={14} /> : <Pin size={14} />}
      </button>
    </div>
  );
}
