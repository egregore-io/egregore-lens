import {
  defaultClosePolicy,
  defaultRegionForKind,
  type SurfaceKind,
} from "@/ui/workbench/protocol";
import { registerSurface } from "./surfaceRegistry";
import { renderSurfaceViaPane } from "./surfacePaneBridge";
import type { SurfaceContribution } from "./types";

// Native Lens surface contributions. Structural metadata (title, default
// region, close policy) lives here; the rendered body delegates to the existing
// pane contribution components through the surface->pane bridge (Phase 5).
const NATIVE_SURFACE_KINDS: SurfaceKind[] = [
  "chat",
  "files",
  "browser",
  "mockups",
  "context",
  "shell",
  "terminal",
  "logs",
  "events",
  "token-timeline",
  "tool-detail",
  "auxiliary",
  "extension",
  "settings",
  "picker",
  "page",
];

function nativeContribution(kind: SurfaceKind): SurfaceContribution {
  return {
    kind,
    title: (surface) => surface.title,
    defaultRegion: defaultRegionForKind(kind),
    closePolicy: (surface) =>
      surface.closePolicy ??
      defaultClosePolicy(defaultRegionForKind(kind), false),
    render: ({ surface, active, contract }) =>
      renderSurfaceViaPane(surface, active, contract),
  };
}

let registered = false;

/** Idempotently register the native Lens surface contributions. */
export function registerDefaultSurfaces(): void {
  if (registered) return;
  registered = true;
  for (const kind of NATIVE_SURFACE_KINDS) {
    registerSurface(nativeContribution(kind));
  }
}
