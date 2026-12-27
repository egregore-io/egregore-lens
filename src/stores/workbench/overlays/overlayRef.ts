// An overlay is a transient, nested UI surface that is NOT part of nav history
// (Back never closes one). This is the serializable identity of an open overlay,
// mirroring the ViewRef philosophy (data, not closures). One variant per kind;
// any props the component needs ride on the variant.
export type OverlayRef =
  | { kind: "command-palette" }
  | { kind: "session-search" }
  | { kind: "create-project"; suggestedFolder?: string }
  | { kind: "ticket-popup"; taskId: string; taskRef?: string | null; version: number }
  | { kind: "reference-overlay"; seq: number }
  | { kind: "overview-decision"; decisionId: string; version: number }
  | { kind: "usage-quick-view" }
  | { kind: "chat-image-gallery"; images: readonly ChatGalleryImage[]; index: number };

/** One image in a conversation's gallery. `localPath` is what
 * "Open in editor" opens; `src` is an already-renderable URL. */
export type ChatGalleryImage = {
  key: string;
  label: string;
  source: "media" | "attachment";
  src?: string;
  localPath?: string;
  mimeType?: string | null;
  thumbPath?: string;
  sourceAgent?: string | null;
  /** Fetches the full picture when it is shown, for one that has no path here. */
  load?: () => Promise<string | null>;
};

// Floating pop-outs live in LayoutStore (FloatingSurfaceLayer); OverlayHost is
// strictly the single centralized modal host.
export type OverlayBand = "modal";

export function overlayBand(ref: OverlayRef): OverlayBand {
  switch (ref.kind) {
    case "command-palette":
    case "session-search":
    case "create-project":
    case "ticket-popup":
    case "reference-overlay":
    case "overview-decision":
    case "usage-quick-view":
    case "chat-image-gallery":
      return "modal";
  }
}

// Stable identity for de-dupe (opening the same overlay twice focuses/updates
// the existing instance) and React keys.
export function overlayRefKey(ref: OverlayRef): string {
  switch (ref.kind) {
    case "command-palette":
      return "command-palette";
    case "session-search":
      return "session-search";
    case "create-project":
      return "create-project";
    case "ticket-popup":
      return "ticket-popup";
    case "reference-overlay":
      return "reference-overlay";
    case "overview-decision":
      return "overview-decision";
    case "usage-quick-view":
      return "usage-quick-view";
    case "chat-image-gallery":
      return "chat-image-gallery";
  }
}
