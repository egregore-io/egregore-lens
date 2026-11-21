/**
 * The H0 title seat of an extension surface (C36,
 * docs/contracts/surface-header-descriptor.md). Precedence:
 *   1. an explicit custom `HeaderControls` (legacy seat, unchanged);
 *   2. a declared header descriptor, filling only the generated chip;
 *   3. the generated chip: instance title (else surface label) + logo.
 * An absent, invalid, unavailable or throwing descriptor renders 3 exactly.
 */
import type { ComponentType } from "react";
import type { LucideIcon } from "lucide-react";
import { Bot, FileText, Folder, Globe, Hash, MessageSquare, SquareTerminal } from "lucide-react";
import type {
  ExtensionSurfaceContribution,
  SurfaceHeaderFactory,
  SurfaceHeaderGlyphId,
  SurfaceHeaderStatusTone,
} from "@/ports";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { PresentationMarkView } from "@/ui/workbench/chrome/header/PresentationMark";
import {
  useSurfaceHeaderDescriptor,
  type SurfaceHeaderRegistration,
} from "./surfaceHeaderOwners";

export type ExtensionTitleSeatKind = "explicit" | "descriptor" | "fallback";

export function chooseExtensionTitleSeat(
  surface: Pick<ExtensionSurfaceContribution, "HeaderControls" | "headerFactory">,
): ExtensionTitleSeatKind {
  if (surface.HeaderControls) return "explicit";
  if (surface.headerFactory) return "descriptor";
  return "fallback";
}

/** The auto-generated extension header chip, byte for byte as before C36. */
export function ExtensionFallbackTitle({
  title,
  Icon,
}: {
  title: string;
  Icon: ComponentType<{ className?: string }>;
}) {
  return (
    <div className="u-row u-flex-1 u-min-w-0" style={{ height: "100%", overflow: "hidden" }}>
      <div className="u-min-w-0 u-flex-1" />
      <div
        className="lens-header-chip u-row u-min-w-0 u-shrink-0 u-gap-1"
        style={{ padding: "0 var(--lens-space-2)", borderRadius: "calc(var(--lens-radius-md) - 2px)" }}
        title={title}
      >
        <Icon className="lens-shell-glyph-sm u-shrink-0" />
        <span className="u-truncate">{title}</span>
      </div>
    </div>
  );
}

/** Draws a descriptor avatar from its opaque seed (decorative; injected). */
export type SurfaceHeaderAvatar = ComponentType<{ seed: string }>;

const GLYPHS: Record<SurfaceHeaderGlyphId, LucideIcon> = {
  agent: Bot,
  chat: MessageSquare,
  thread: Hash,
  terminal: SquareTerminal,
  file: FileText,
  folder: Folder,
  web: Globe,
};

// Shipped foundation tokens (src/ui/design/foundations/tokens.css), defined
// for both themes; pinned by the tone-resolution test.
const TONE_COLOR: Record<SurfaceHeaderStatusTone, string> = {
  neutral: "var(--lens-text-muted)",
  positive: "var(--lens-good)",
  warning: "var(--lens-warning)",
  danger: "var(--lens-danger)",
};

const SECONDARY_TEXT = { color: "var(--lens-text-muted)" } as const;

/**
 * A declared descriptor rendered THROUGH the generated chip. Field-level
 * fallback: no title shows the instance title; no leading shows the logo. An
 * absent descriptor renders the generated chip exactly.
 */
export function ExtensionDescriptorTitle({
  factory,
  fallbackTitle,
  Icon,
  Avatar,
  pane,
  registration,
}: {
  factory: SurfaceHeaderFactory;
  /** The contribution's registration; removal or replacement retires the owner. */
  registration: SurfaceHeaderRegistration;
  fallbackTitle: string;
  Icon: ComponentType<{ className?: string }>;
  Avatar: SurfaceHeaderAvatar;
  pane: Pick<WorkbenchPane, "id" | "surfaceId" | "params">;
}) {
  const descriptor = useSurfaceHeaderDescriptor(
    factory,
    pane.surfaceId ?? pane.id,
    pane.params,
    registration,
  );
  if (!descriptor) return <ExtensionFallbackTitle title={fallbackTitle} Icon={Icon} />;
  const title = descriptor.title ?? fallbackTitle;
  const leading = descriptor.leading;
  const Glyph = leading?.kind === "glyph" ? GLYPHS[leading.id] : null;
  return (
    <div className="u-row u-flex-1 u-min-w-0" style={{ height: "100%", overflow: "hidden" }}>
      <div className="u-min-w-0 u-flex-1" />
      <div
        className="lens-header-chip u-row u-min-w-0 u-shrink-0 u-gap-1"
        style={{ padding: "0 var(--lens-space-2)", borderRadius: "calc(var(--lens-radius-md) - 2px)" }}
        title={title}
        data-surface-header="descriptor"
      >
        {leading?.kind === "avatar" ? (
          <span className="u-row u-shrink-0" aria-hidden="true" data-surface-header="avatar">
            <Avatar seed={leading.seed} />
          </span>
        ) : Glyph && leading?.kind === "glyph" ? (
          <span className="u-row u-shrink-0" aria-hidden="true" data-surface-header-glyph={leading.id}>
            <Glyph className="lens-shell-glyph-sm u-shrink-0" aria-hidden="true" />
          </span>
        ) : (
          <Icon className="lens-shell-glyph-sm u-shrink-0" />
        )}
        <span className="u-truncate" data-surface-header="title">{title}</span>
        {descriptor.subtitleMark ? (
          // Amendment 1: the mark REPLACES the subtitle text; that text is
          // its fallback when the mark id is not in the host registry.
          <span className="u-row u-shrink-0" data-surface-header="subtitle-mark" style={SECONDARY_TEXT}>
            <PresentationMarkView
              mark={descriptor.subtitleMark}
              fallbackText={descriptor.subtitle ?? descriptor.subtitleMark.label}
            />
          </span>
        ) : descriptor.subtitle ? (
          <span className="u-truncate" data-surface-header="subtitle" style={SECONDARY_TEXT}>
            {descriptor.subtitle}
          </span>
        ) : null}
        {descriptor.status ? (
          <span
            className="u-row u-shrink-0 u-gap-1"
            data-surface-header="status"
            data-tone={descriptor.status.tone}
            style={SECONDARY_TEXT}
          >
            <span
              role="img"
              aria-label={`Status: ${descriptor.status.label}`}
              style={{
                width: "calc(var(--lens-space-1) * 1.5)",
                height: "calc(var(--lens-space-1) * 1.5)",
                borderRadius: "var(--lens-radius-full)",
                background: TONE_COLOR[descriptor.status.tone],
              }}
            />
            <span aria-hidden="true">{descriptor.status.label}</span>
          </span>
        ) : null}
      </div>
    </div>
  );
}
