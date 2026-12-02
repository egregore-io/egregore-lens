import { useState } from "react";
import { ChevronDown, PanelLeft, PanelRight, Pin } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";
import { cn } from "@/lib/utils";
import type {
  ChatSide,
  PreviewPlacementMode,
  ResolvedPreviewSide,
} from "@/stores/workbench/explorer/previewPlacement";

export type PreviewPlacementMenuProps = {
  mode: PreviewPlacementMode;
  activeChatSide: ChatSide;
  resolvedSide: ResolvedPreviewSide;
  onSelect: (mode: PreviewPlacementMode) => void;
};

export function previewPlacementLabel(
  mode: PreviewPlacementMode,
  resolvedSide: ResolvedPreviewSide,
): string {
  if (mode === "pinned") return "Pinned";
  if (mode === "left") return "Left";
  if (mode === "right") return "Right";
  return `${resolvedSide === "left" ? "Left" : "Right"} · Auto`;
}

export function PreviewPlacementMenu({
  mode,
  activeChatSide,
  resolvedSide,
  onSelect,
}: PreviewPlacementMenuProps) {
  const [open, setOpen] = useState(false);
  const autoSideLabel = activeChatSide === "left" ? "Right" : "Left";
  const label = previewPlacementLabel(mode, resolvedSide);
  const isPinned = mode === "pinned";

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
          data-preview-placement={mode}
          data-resolved-placement={resolvedSide}
          title="Preview placement (defaults opposite active chat)"
        >
          {isPinned ? (
            <Pin className="lens-preview-placement-ico" aria-hidden="true" />
          ) : resolvedSide === "left" ? (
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
      >
        <div
          className="lens-preview-placement-menu"
          role="menu"
          aria-label="Preview placement"
        >
          <span className="lens-preview-placement-heading">
            Preview placement
          </span>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={mode === "auto"}
            className={cn(
              "lens-preview-placement-option",
              mode === "auto" && "is-active",
            )}
            data-placement-option="auto"
            onClick={() => choose("auto")}
          >
            <span>Auto (opposite chat)</span>
            <span className="lens-preview-placement-sub">{autoSideLabel}</span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={mode === "left"}
            className={cn(
              "lens-preview-placement-option",
              mode === "left" && "is-active",
            )}
            data-placement-option="left"
            onClick={() => choose("left")}
          >
            <span>Dock left</span>
            <span className="lens-preview-placement-sub">Left of chat</span>
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={mode === "right"}
            className={cn(
              "lens-preview-placement-option",
              mode === "right" && "is-active",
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
            aria-checked={mode === "pinned"}
            className={cn(
              "lens-preview-placement-option",
              mode === "pinned" && "is-active",
            )}
            data-placement-option="pinned"
            onClick={() => choose("pinned")}
          >
            <span>Pin preview</span>
            <span className="lens-preview-placement-sub">Stays open</span>
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
