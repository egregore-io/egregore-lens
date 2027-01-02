import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  ChevronDown,
  Columns2,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PictureInPicture2,
  Pin,
} from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";
import { paneSplittingEnabled } from "@/lib/buildFeatures";
import { cn } from "@/lib/utils";
import type {
  ChatSide,
  FilesPlacement,
  PreviewPlacementMode,
  ResolvedPreviewSide,
} from "@/stores/workbench/explorer/previewPlacement";

export type PreviewPlacementMenuProps = {
  mode: PreviewPlacementMode;
  activeChatSide: ChatSide;
  resolvedSide: ResolvedPreviewSide;
  livePlacement?: FilesPlacement | null;
  onSelect: (mode: PreviewPlacementMode) => void;
};

export function previewPlacementLabel(
  mode: PreviewPlacementMode,
  resolvedSide: ResolvedPreviewSide,
  livePlacement?: FilesPlacement | null,
): string {
  if (livePlacement === "floating" || (!livePlacement && mode === "floating")) {
    return "Floating";
  }
  if (mode === "pinned") return "Pinned";
  if (livePlacement === "center" || (!livePlacement && mode === "center")) {
    return "Center";
  }
  if (livePlacement === "bottom" || (!livePlacement && mode === "bottom")) {
    return "Bottom";
  }
  if (livePlacement === "left") {
    return mode === "auto" ? "Left · Auto" : "Left";
  }
  if (livePlacement === "right") {
    return mode === "auto" ? "Right · Auto" : "Right";
  }
  if (mode === "left") return "Left";
  if (mode === "right") return "Right";
  return `${resolvedSide === "left" ? "Left" : "Right"} · Auto`;
}

export function PreviewPlacementMenu({
  mode,
  activeChatSide,
  resolvedSide,
  livePlacement = null,
  onSelect,
}: PreviewPlacementMenuProps) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const autoSideLabel = activeChatSide === "left" ? "Right" : "Left";
  const label = previewPlacementLabel(mode, resolvedSide, livePlacement);
  const effective = livePlacement ?? (mode === "auto" ? resolvedSide : mode);
  const isFloating = effective === "floating";
  const isPinned = mode === "pinned" && !isFloating;
  const isLeft = effective === "left" && mode !== "auto";
  const isRight = effective === "right" && mode !== "auto" && mode !== "pinned";
  const isCenter = effective === "center";
  const isBottom = effective === "bottom";
  const isAuto = mode === "auto" && !isFloating;

  const choose = (next: PreviewPlacementMode) => {
    setOpen(false);
    onSelect(next);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "lens-preview-placement-btn",
            isPinned && "is-pinned",
          )}
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={`Preview placement: ${label}`}
          data-preview-placement={isFloating ? "floating" : mode}
          data-resolved-placement={isFloating ? "floating" : livePlacement ?? resolvedSide}
          title="Preview placement (float or dock left, right, center, bottom)"
        >
          {isFloating ? (
            <PictureInPicture2 className="lens-preview-placement-ico" aria-hidden="true" />
          ) : isPinned ? (
            <Pin className="lens-preview-placement-ico" aria-hidden="true" />
          ) : isBottom ? (
            <PanelBottom className="lens-preview-placement-ico" aria-hidden="true" />
          ) : isCenter ? (
            <Columns2 className="lens-preview-placement-ico" aria-hidden="true" />
          ) : effective === "left" ? (
            <PanelLeft className="lens-preview-placement-ico" aria-hidden="true" />
          ) : (
            <PanelRight className="lens-preview-placement-ico" aria-hidden="true" />
          )}
          <span className="lens-preview-placement-label">{label}</span>
          <ChevronDown className="lens-preview-placement-caret" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="lens-preview-placement-popover"
        sideOffset={5}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          const menu = menuRef.current;
          if (!menu) return;
          const target =
            menu.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]:not(:disabled)') ??
            menu.querySelector<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)');
          target?.focus();
        }}
      >
        <div
          ref={menuRef}
          className="lens-preview-placement-menu"
          role="menu"
          aria-label="Preview placement"
          onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
            const items = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)'),
            );
            if (items.length === 0) return;
            const current = items.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === "ArrowDown") {
              event.preventDefault();
              items[(current + 1 + items.length) % items.length]?.focus();
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              items[(current - 1 + items.length) % items.length]?.focus();
            } else if (event.key === "Home") {
              event.preventDefault();
              items[0]?.focus();
            } else if (event.key === "End") {
              event.preventDefault();
              items[items.length - 1]?.focus();
            }
          }}
        >
          <span className="lens-preview-placement-heading">
            Preview placement
          </span>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={isFloating}
            className={cn(
              "lens-preview-placement-option",
              isFloating && "is-active",
            )}
            data-placement-option="floating"
            onClick={() => choose("floating")}
          >
            <span>Float window</span>
            <span className="lens-preview-placement-sub">Floating</span>
          </button>
          {paneSplittingEnabled ? (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={isLeft}
              className={cn(
                "lens-preview-placement-option",
                isLeft && "is-active",
              )}
              data-placement-option="left"
              onClick={() => choose("left")}
            >
              <span>Dock left</span>
              <span className="lens-preview-placement-sub">Left of chat</span>
            </button>
          ) : null}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={isRight}
            className={cn(
              "lens-preview-placement-option",
              isRight && "is-active",
            )}
            data-placement-option="right"
            onClick={() => choose("right")}
          >
            <span>Dock right</span>
            <span className="lens-preview-placement-sub">Right of chat</span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={isCenter}
            className={cn(
              "lens-preview-placement-option",
              isCenter && "is-active",
            )}
            data-placement-option="center"
            onClick={() => choose("center")}
          >
            <span>Dock center</span>
            <span className="lens-preview-placement-sub">Center pane</span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={isBottom}
            className={cn(
              "lens-preview-placement-option",
              isBottom && "is-active",
            )}
            data-placement-option="bottom"
            onClick={() => choose("bottom")}
          >
            <span>Dock bottom</span>
            <span className="lens-preview-placement-sub">Bottom dock</span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={isPinned}
            className={cn(
              "lens-preview-placement-option",
              isPinned && "is-active",
            )}
            data-placement-option="pinned"
            onClick={() => choose("pinned")}
          >
            <span>Pin preview</span>
            <span className="lens-preview-placement-sub">Right · stays open</span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={isAuto}
            className={cn(
              "lens-preview-placement-option",
              isAuto && "is-active",
            )}
            data-placement-option="auto"
            onClick={() => choose("auto")}
          >
            <span>Auto (opposite chat)</span>
            <span className="lens-preview-placement-sub">{autoSideLabel}</span>
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
