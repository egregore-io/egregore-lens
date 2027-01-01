import type { ComponentType } from "react";
import type { OverlayRef } from "@/stores/workbench/overlays/overlayRef";
import type { CloseOverlayOptions } from "@/stores/workbench/overlays/overlayStore";
import { assertOverlayKindRegistrationUnique } from "@/ui/workbench/contracts/conformanceGate";

export type OverlayRenderProps<K extends OverlayRef["kind"]> = {
  // NOT named `ref`: React reserves `ref` and strips it from a function
  // component's props, so the overlay would never receive its identity.
  overlayRef: Extract<OverlayRef, { kind: K }>;
  close: (options?: CloseOverlayOptions) => void;
  /** Stable overlay stack id assigned by OverlayHost. */
  overlayId?: string;
};
export type OverlayComponent<K extends OverlayRef["kind"]> = ComponentType<
  OverlayRenderProps<K>
>;

/** How an overlay responds to user dismissal gestures. Owned centrally by
 * OverlayHost so no modal needs its own listener. */
export type OverlayDismissal = {
  /** Close when Escape is pressed (handled by the single escapeCoordinator). */
  escape: boolean;
  /** Close when the user clicks the backdrop area outside the panel. */
  backdrop: boolean;
};

/** Optional presentation metadata applied to the centralized `.lens-overlay-band` wrapper. */
export type OverlayBandMeta = {
  /** Extra CSS class applied to the `.lens-overlay-band` backdrop wrapper. */
  bandClassName?: string;
  /** Optional `data-placement` attribute applied to `.lens-overlay-band`. */
  bandPlacement?: "center" | "top" | "sheet";
  /** Holds much: on a plain close it is gone from the screen at once and taken apart when the window is quiet. */
  takenApartLater?: boolean;
};

type RegistryEntry = {
  component: OverlayComponent<OverlayRef["kind"]>;
  dismissal: OverlayDismissal | null;
  bandMeta: OverlayBandMeta | null;
};

// Module-level registry: mirrors registerWorkbenchView/getWorkbenchView.
// Components are registered by kind once at module init time.
const registry = new Map<OverlayRef["kind"], RegistryEntry>();

export function registerOverlay<K extends OverlayRef["kind"]>(
  kind: K,
  component: OverlayComponent<K>,
  dismissal?: OverlayDismissal,
  bandMeta?: OverlayBandMeta,
): void {
  // L7 registration uniqueness: a second, DIFFERENT component for the same kind
  // is ambiguous at render. Idempotent re-registration of the same component
  // (HMR / module re-eval) is allowed.
  const existing = registry.get(kind);
  const hasConflict = existing !== undefined && existing.component !== (component as unknown as OverlayComponent<OverlayRef["kind"]>);
  assertOverlayKindRegistrationUnique(kind, hasConflict);

  // Double-Cast through unknown: the host always narrows `ref` by `kind` before
  // rendering so the component receives its precise ref variant at runtime.
  // The variance mismatch (K is narrower than the union) prevents a direct cast.
  registry.set(kind, {
    component: component as unknown as OverlayComponent<OverlayRef["kind"]>,
    dismissal: dismissal ?? null,
    bandMeta: bandMeta ?? null,
  });
}

/** Returns the component for a kind, or null if none is registered. */
export function getOverlay(
  kind: OverlayRef["kind"],
): OverlayComponent<OverlayRef["kind"]> | null {
  return registry.get(kind)?.component ?? null;
}

/** Returns the dismissal config for a kind, or null if not registered or not
 * provided at registration time. */
export function getDismissal(
  kind: OverlayRef["kind"],
): OverlayDismissal | null {
  return registry.get(kind)?.dismissal ?? null;
}

/** Returns optional backdrop wrapper presentation metadata for a kind. */
export function getOverlayBandMeta(
  kind: OverlayRef["kind"],
): OverlayBandMeta | null {
  return registry.get(kind)?.bandMeta ?? null;
}

/**
 * Clear the registry. Call in beforeEach for test isolation.
 * Not intended for production use.
 */
export function __resetOverlayRegistryForTest(): void {
  registry.clear();
}
