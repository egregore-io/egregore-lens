import { getRegisteredExtensionSurface } from "@/stores/extensions/extensionHost";
import type { SurfaceInstanceStateDefinition } from "../contracts/surfaceInstanceState";
import type {
  SurfaceCardinality,
  SurfaceInstance,
  SurfaceOpenInput,
} from "./tiling";
import {
  extensionPaneContributionId,
  getPaneContribution,
} from "./paneContributions";

export type RegisteredSurfaceDefinition = {
  cardinality?: SurfaceCardinality;
  instanceState?: SurfaceInstanceStateDefinition;
};

type SurfaceDefinitionLookup = Pick<
  SurfaceOpenInput,
  "kind" | "extensionId" | "extensionSurfaceId" | "params" | "surfaceId"
>;

export function registeredSurfaceDefinition(
  value: SurfaceDefinitionLookup,
): RegisteredSurfaceDefinition | null {
  if (
    value.kind === "extension" &&
    value.extensionId &&
    value.extensionSurfaceId
  ) {
    return (
      getRegisteredExtensionSurface(
        value.extensionId,
        value.extensionSurfaceId,
      )?.surface ?? null
    );
  }

  const dynamicId =
    value.kind === "page" && typeof value.params?.contributionId === "string"
      ? value.params.contributionId
      : null;
  return (
    (dynamicId ? getPaneContribution(dynamicId) : undefined) ??
    (value.surfaceId ? getPaneContribution(value.surfaceId) : undefined) ??
    getPaneContribution(value.kind) ??
    (value.extensionId && value.extensionSurfaceId
      ? getPaneContribution(
          extensionPaneContributionId(
            value.extensionId,
            value.extensionSurfaceId,
          ),
        )
      : null) ??
    null
  );
}

export function resolveSurfaceInstanceStateDefinition(
  surface: SurfaceInstance,
): SurfaceInstanceStateDefinition | null {
  return registeredSurfaceDefinition(surface)?.instanceState ?? null;
}
