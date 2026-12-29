import { getRegisteredExtensionSurface } from "@/stores/extensions/extensionHost";
import type { SurfaceOpenInput } from "./tiling";
import { registeredSurfaceDefinition } from "./surfaceDefinitions";
import {
  extensionPaneContributionId,
  getPaneContribution,
  type PaneContribution,
} from "./paneContributions";

export type OpenInputFieldPolicy =
  | { class: "per-open" }
  | { class: "registered-carried" }
  | { class: "forbidden" };

export const OPEN_INPUT_FIELD_POLICY = {
  associations: { class: "per-open" },
  behind: { class: "per-open" },
  chatBinding: { class: "per-open" },
  cardinality: { class: "registered-carried" },
  closePolicy: { class: "per-open" },
  companionOf: { class: "registered-carried" },
  contextScopeBinding: { class: "per-open" },
  dedupeParams: { class: "per-open" },
  ignoreFloatingMatch: { class: "per-open" },
  terminalBinding: { class: "per-open" },
  detachable: { class: "registered-carried" },
  exit: { class: "per-open" },
  extensionId: { class: "per-open" },
  extensionSurfaceId: { class: "per-open" },
  headerInset: { class: "registered-carried" },
  homeRegion: { class: "per-open" },
  kind: { class: "per-open" },
  navProvenance: { class: "per-open" },
  paneContextBinding: { class: "per-open" },
  ownsHeader: { class: "registered-carried" },
  params: { class: "per-open" },
  placement: { class: "per-open" },
  presentation: { class: "registered-carried" },
  regionAffinity: { class: "per-open" },
  regionClaim: { class: "registered-carried" },
  sessionId: { class: "per-open" },
  surfaceId: { class: "per-open" },
  title: { class: "per-open" },
  wholeScreenRight: { class: "per-open" },
} satisfies Record<keyof SurfaceOpenInput, OpenInputFieldPolicy>;

export type RegisteredCarriedField =
  | "cardinality"
  | "companionOf"
  | "detachable"
  | "headerInset"
  | "ownsHeader"
  | "presentation"
  | "regionClaim";

type RegisteredOpenInputTruth = Partial<
  Pick<SurfaceOpenInput, RegisteredCarriedField>
> & {
  checkedFields: readonly RegisteredCarriedField[];
};

export function enforceSurfaceOpenInputPolicy(
  input: SurfaceOpenInput,
): SurfaceOpenInput {
  const truth = registeredOpenInputTruth(input);
  if (!truth) return input;
  assertRegisteredCarriedFields(input, truth);
  return applyRegisteredCarriedFields(input, truth);
}

function registeredOpenInputTruth(
  input: SurfaceOpenInput,
): RegisteredOpenInputTruth | null {
  const definition = registeredSurfaceDefinition(input);
  if (input.kind === "extension" && input.extensionId && input.extensionSurfaceId) {
    const match = getRegisteredExtensionSurface(
      input.extensionId,
      input.extensionSurfaceId,
    );
    if (!match) return null;
    return {
      checkedFields: [
        "cardinality",
        "companionOf",
        "headerInset",
        "presentation",
        "regionClaim",
      ],
      ...(definition?.cardinality !== undefined
        ? { cardinality: definition.cardinality }
        : {}),
      ...(match.surface.companionOf !== undefined
        ? {
            companionOf: {
              extensionId: input.extensionId,
              extensionSurfaceId: match.surface.companionOf,
            },
          }
        : {}),
      ...(match.surface.headerInset !== undefined
        ? { headerInset: match.surface.headerInset }
        : {}),
      ...(match.surface.presentation !== undefined
        ? { presentation: match.surface.presentation }
        : {}),
      ...(match.surface.regionClaim !== undefined
        ? { regionClaim: match.surface.regionClaim }
        : {}),
    };
  }

  const contribution = nativePaneContributionForOpenInput(input);
  if (!contribution) return null;
  return {
    checkedFields: ["cardinality", "detachable", "headerInset"],
    ...(definition?.cardinality !== undefined
      ? { cardinality: definition.cardinality }
      : {}),
    ...(contribution.detachable !== undefined
      ? { detachable: contribution.detachable }
      : {}),
    ...(contribution.headerInset !== undefined
      ? { headerInset: contribution.headerInset }
      : {}),
  };
}

function nativePaneContributionForOpenInput(
  input: SurfaceOpenInput,
): PaneContribution | undefined {
  if (input.kind === "extension") return undefined;
  const dynamicContributionId =
    input.kind === "page" && input.params
      ? stringValue(input.params.contributionId)
      : null;
  return (
    (dynamicContributionId
      ? getPaneContribution(dynamicContributionId)
      : undefined) ??
    (input.surfaceId ? getPaneContribution(input.surfaceId) : undefined) ??
    getPaneContribution(input.kind) ??
    (input.extensionId && input.extensionSurfaceId
      ? getPaneContribution(
          extensionPaneContributionId(input.extensionId, input.extensionSurfaceId),
        )
      : undefined)
  );
}

function assertRegisteredCarriedFields(
  input: SurfaceOpenInput,
  truth: RegisteredOpenInputTruth,
): void {
  for (const field of truth.checkedFields) {
    if (!Object.hasOwn(input, field)) continue;
    const actual = input[field];
    const expected = truth[field];
    if (valuesEqual(actual, expected)) continue;
    throw new Error(
      `SurfaceOpenInput.${field} must match the registered contribution at openSurface. ` +
        `Received ${formatValue(actual)} but registered ${formatValue(expected)}.`,
    );
  }
}

function applyRegisteredCarriedFields(
  input: SurfaceOpenInput,
  truth: RegisteredOpenInputTruth,
): SurfaceOpenInput {
  return {
    ...input,
    ...definedRegisteredFields(truth),
  };
}

function definedRegisteredFields(
  truth: RegisteredOpenInputTruth,
): Partial<SurfaceOpenInput> {
  const out: Partial<SurfaceOpenInput> = {};
  for (const field of truth.checkedFields) {
    const value = truth[field];
    if (value !== undefined) {
      (out as Record<string, unknown>)[field] = value;
    }
  }
  return out;
}

function valuesEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function formatValue(value: unknown): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}
