// An overlay is a transient, nested UI surface that is NOT part of nav history
// (Back never closes one). This is the serializable identity of an open overlay,
// mirroring the ViewRef philosophy (data, not closures). One variant per kind;
// any props the component needs ride on the variant.
export type OverlayRef =
  | { kind: "command-palette" }
  | { kind: "session-search" }
  | { kind: "create-project" }
  | { kind: "session-details"; sessionId: string };

export type OverlayBand = "floating" | "modal";

export function overlayBand(ref: OverlayRef): OverlayBand {
  switch (ref.kind) {
    case "command-palette":
    case "session-search":
    case "create-project":
    case "session-details":
      return "modal";
  }
}

// Stable identity for de-dupe (opening the same overlay twice focuses the
// existing instance) and React keys. Include the discriminating props.
export function overlayRefKey(ref: OverlayRef): string {
  switch (ref.kind) {
    case "command-palette":
      return "command-palette";
    case "session-search":
      return "session-search";
    case "create-project":
      return "create-project";
    case "session-details":
      return `session-details:${ref.sessionId}`;
  }
}
