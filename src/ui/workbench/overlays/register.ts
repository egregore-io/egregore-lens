import { createElement, lazy, Suspense, type ComponentProps, type ComponentType } from "react";
import { getOverlay, registerOverlay } from "./overlayRegistry";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lazyOverlay<C extends ComponentType<any>>(
  loader: () => Promise<{ default: C }>,
): ComponentType<ComponentProps<C>> {
  const Lazy = lazy(loader);
  return function LazyRegisteredOverlay(props: ComponentProps<C>) {
    return createElement(
      Suspense,
      { fallback: null },
      createElement(Lazy as ComponentType<ComponentProps<C>>, props),
    );
  };
}

const CommandPalette = lazyOverlay(() =>
  import("@/ui/workbench/chrome/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const SessionSearchOverlay = lazyOverlay(() =>
  import("@/ui/workbench/chrome/SessionSearchOverlay").then((m) => ({ default: m.SessionSearchOverlay })),
);
const CreateProjectModal = lazyOverlay(() =>
  import("@/ui/features/projects/CreateProjectModal").then((m) => ({ default: m.CreateProjectModal })),
);
const ReferenceOverlayModal = lazyOverlay(() =>
  import("@/ui/features/references/chips/referenceOverlay").then((m) => ({ default: m.ReferenceOverlayModal })),
);

let registered = false;
export function registerDefaultOverlays(): void {
  if (registered) return;
  registered = true;
  registerOverlay("command-palette", CommandPalette, { escape: true, backdrop: true });
  registerOverlay("session-search", SessionSearchOverlay, { escape: true, backdrop: true });
  registerOverlay("create-project", CreateProjectModal, { escape: true, backdrop: true });
  // Lazy chip opens and the initial host mount share one registration.
  if (getOverlay("reference-overlay") === null) {
    registerOverlay(
      "reference-overlay",
      ReferenceOverlayModal,
      { escape: true, backdrop: true },
      { bandClassName: "lens-dialog-frame-overlay lens-refoverlay-layer", bandPlacement: "top" },
    );
  }
}
registerDefaultOverlays();

/**
 * Reset the registered flag. Call in beforeEach (after __resetOverlayRegistryForTest)
 * so tests can drive registerDefaultOverlays() with a clean registry.
 * Not intended for production use.
 */
export function __resetDefaultOverlaysForTest(): void {
  registered = false;
}
