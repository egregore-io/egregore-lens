import { deriveViewStateStrict, type DeriveViewStateInput } from "./viewState";
import type { ViewRef } from "./viewRef";

/**
 * Derive the initial navigation seed from the hydrated layout.
 *
 * Delegates to `deriveViewStateStrict`, which throws (fail-loud) when the
 * layout has no navigable main view — invalid at boot time. The public name
 * `seedRefFromLayout` stays stable; the authoritative throw message lives in
 * `deriveViewStateStrict`.
 */
export const seedRefFromLayout: (input: DeriveViewStateInput) => ViewRef =
  deriveViewStateStrict;
