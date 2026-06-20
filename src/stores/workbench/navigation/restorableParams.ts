import type { ViewRef } from "./viewRef";
import type { ExtensionSurfaceContribution } from "@/ports/extensions/ExtensionPort";
import type { WorkbenchViewDefinition } from "@/ui/workbench/protocol/views";

export type RestorableParamsDeps = {
  getSurfaceContribution(
    extensionId: string,
    surfaceId: string,
  ): ExtensionSurfaceContribution | null;
  getViewDefinition(viewId: string): WorkbenchViewDefinition | null;
};

/**
 * Returns the declared durable param keys for the owner of `ref`.
 *
 * - `extension-surface` → the matching `ExtensionSurfaceContribution.restorableParams ?? []`
 * - `takeover` → the matching `WorkbenchViewDefinition.restorableParams ?? []`
 * - anything else → `[]`
 *
 * `deps` is injected so this helper stays pure and unit-testable without
 * touching any live registry or React context.
 */
export function restorableParamsFor(
  ref: ViewRef,
  deps: RestorableParamsDeps,
): readonly string[] {
  if (ref.kind === "extension-surface") {
    const contribution = deps.getSurfaceContribution(
      ref.extensionId,
      ref.extensionSurfaceId,
    );
    return contribution?.restorableParams ?? [];
  }
  if (ref.kind === "takeover") {
    const viewDef = deps.getViewDefinition(ref.viewDefId);
    return viewDef?.restorableParams ?? [];
  }
  return [];
}
