/**
 * Shared bounded presentation mark (C36 Amendment 1, C35): ONE host validator
 * and renderer for the header `subtitleMark` and the project Fleet
 * `detailMark`. A mark replaces only the plain text it accompanies.
 *
 * - `id` must be an EXACT id of the shipped provider mark registry
 *   (`isProviderLogoId`), checked before `ProviderLogo` is called, so its
 *   legacy family extraction can never widen the set. An unknown id keeps the
 *   plain fallback text visible, with the same accessible name and tooltip.
 * - `id` is bounded (64 code points, no control characters) before it is kept;
 *   `label` (accessible name) and `tooltip` (visible hover text) are separate,
 *   plain and bounded; `emphasis` is presentation only.
 * - The mark is informational: no button role, no click action. It shows its
 *   tooltip through the app's tooltip primitive on hover and on keyboard focus
 *   (focusable on its own, or opened by a parent that owns the focus).
 * - `normal` draws the brand mark unmodified (currentColor marks take the
 *   theme's primary text colour); `muted` is ONE shared treatment: grayscale
 *   at `--lens-mark-muted-opacity`, so every mark reads as muted.
 */
import { useEffect, useState, type CSSProperties } from "react";
import type { PresentationMark } from "@/ports";
import { isProviderLogoId, ProviderLogo } from "@/ui/components/ProviderLogo";
import {
  TooltipContent,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
} from "@/ui/design/primitives";

export const PRESENTATION_MARK_BOUNDS = Object.freeze({ id: 64, label: 80, tooltip: 40 });

const MARK_FIELDS = new Set(["id", "label", "tooltip", "emphasis"]);
// Unicode category Cc, as the other host text bounds.
const CONTROL_GLOBAL = /[\u0000-\u001f\u007f-\u009f]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * An id is opaque and never rewritten: 1..64 code points, no control
 * characters, checked before anything keeps it. Ids outside the registry
 * within this bound are kept (they render the fallback text).
 */
function boundedId(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  // More than 2x the bound in UTF-16 units is over the bound in code points.
  if (value.length > PRESENTATION_MARK_BOUNDS.id * 2 || CONTROL.test(value)) return null;
  let length = 0;
  for (const _ of value) length += 1;
  return length > PRESENTATION_MARK_BOUNDS.id ? null : value;
}

/** Control characters removed, trimmed, 1..max code points; else null. */
export function presentationPlainText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(CONTROL_GLOBAL, "").trim();
  let length = 0;
  for (const _ of text) length += 1;
  return length === 0 || length > max ? null : text;
}

/**
 * The validated, frozen mark or `null` (malformed: the caller keeps its plain
 * text). An id outside the registry is kept: it renders the fallback text.
 */
export function validatePresentationMark(raw: unknown): PresentationMark | null {
  try {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const proto = Object.getPrototypeOf(raw);
    if (proto !== Object.prototype && proto !== null) return null;
    const record: Record<string, unknown> = {};
    for (const key of Reflect.ownKeys(raw)) {
      if (typeof key !== "string" || !MARK_FIELDS.has(key)) return null;
      record[key] = (raw as Record<string, unknown>)[key];
    }
    const id = boundedId(record.id);
    if (!id) return null;
    const label = presentationPlainText(record.label, PRESENTATION_MARK_BOUNDS.label);
    const tooltip = presentationPlainText(record.tooltip, PRESENTATION_MARK_BOUNDS.tooltip);
    if (!label || !tooltip) return null;
    const emphasis = record.emphasis ?? "normal";
    if (emphasis !== "normal" && emphasis !== "muted") return null;
    return Object.freeze({ id, label, tooltip, emphasis });
  } catch {
    return null;
  }
}

const NORMAL: CSSProperties = { color: "var(--lens-text-primary)" };
const MUTED: CSSProperties = {
  color: "var(--lens-text-primary)",
  filter: "grayscale(1)",
  opacity: "var(--lens-mark-muted-opacity)",
};

export function PresentationMarkView({
  mark,
  fallbackText,
  focusable = true,
  open = false,
}: {
  mark: PresentationMark;
  /** Shown instead of the mark when its id is not in the registry. */
  fallbackText: string;
  /** False inside an interactive parent (no nested tab stop); pass `open`. */
  focusable?: boolean;
  /** Parent-owned focus that should also show the tooltip. */
  open?: boolean;
}) {
  const [own, setOwn] = useState(false);
  // Escape dismisses a parent-owned focus episode; the episode ends when the
  // parent's focus does, and a later hover or focus of the mark reopens.
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!open) setDismissed(false);
  }, [open]);
  const known = isProviderLogoId(mark.id);
  const emphasis = mark.emphasis === "muted" ? "muted" : "normal";
  return (
    <TooltipProvider>
      <TooltipRoot
        open={(open && !dismissed) || own}
        onOpenChange={(next) => {
          if (next) setDismissed(false);
          setOwn(next);
        }}
      >
        <TooltipTrigger asChild>
          <span
            role="img"
            aria-label={mark.label}
            className="u-row u-shrink-0"
            data-presentation-mark={known ? mark.id : "text"}
            // The tooltip primitive is the hover text; an empty title keeps an
            // ancestor's native title (row or chip) from stacking over it.
            title=""
            data-emphasis={emphasis}
            // Emphasis treats the drawn mark only; fallback text keeps the
            // surrounding text colour (adjacent contrast is never lowered).
            style={known ? (emphasis === "muted" ? MUTED : NORMAL) : undefined}
            {...(focusable ? { tabIndex: 0 } : {})}
          >
            {known ? (
              <ProviderLogo providerKey={mark.id} size={14} className="lens-shell-glyph-sm" />
            ) : (
              <span aria-hidden="true">{fallbackText}</span>
            )}
          </span>
        </TooltipTrigger>
        <TooltipContent onEscapeKeyDown={() => setDismissed(true)}>{mark.tooltip}</TooltipContent>
      </TooltipRoot>
    </TooltipProvider>
  );
}
