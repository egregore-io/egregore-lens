import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { isChatPaneBinding } from "@/ui/workbench/protocol/chatPaneBinding";
import { isContextScopeBinding } from "@/ui/workbench/protocol/contextScopeBinding";
import { isPaneContextBinding } from "@/ui/workbench/protocol/paneContextBinding";
import { isTerminalPaneBinding } from "@/ui/workbench/protocol/terminalBinding";

export type RehydrationSource =
  | "persisted"
  | "derived-from-surface-kind"
  | "derived-from-registered-contribution"
  | "runtime-only"
  | "forbidden";

export type RehydrationPolicy =
  | {
      source: "persisted";
      required: boolean;
      validate(value: unknown): boolean;
    }
  | {
      source:
        | "derived-from-surface-kind"
        | "derived-from-registered-contribution";
      required: false;
      fillWhen: "missing-only";
      validate(value: unknown): boolean;
    }
  | {
      source: "runtime-only" | "forbidden";
      required: false;
      validate(value: unknown): false;
    };

const isString = (value: unknown): boolean => typeof value === "string";
const isBoolean = (value: unknown): boolean => typeof value === "boolean";
const isObject = (value: unknown): boolean =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isArray = (value: unknown): boolean => Array.isArray(value);
const isStringLiteral =
  <T extends string>(values: readonly T[]) =>
  (value: unknown): boolean =>
    typeof value === "string" && values.includes(value as T);

function persisted(
  required: boolean,
  validate: (value: unknown) => boolean,
): RehydrationPolicy {
  return { source: "persisted", required, validate };
}

function derivedFromSurfaceKind(
  validate: (value: unknown) => boolean,
): RehydrationPolicy {
  return {
    source: "derived-from-surface-kind",
    required: false,
    fillWhen: "missing-only",
    validate,
  };
}

function derivedFromRegisteredContribution(
  validate: (value: unknown) => boolean,
): RehydrationPolicy {
  return {
    source: "derived-from-registered-contribution",
    required: false,
    fillWhen: "missing-only",
    validate,
  };
}

export const SURFACE_REHYDRATION_FIELDS = {
  id: persisted(true, isString),
  kind: persisted(true, isString),
  title: persisted(true, isString),
  closePolicy: persisted(true, isString),
  regionAffinity: persisted(true, isString),
  homeRegion: persisted(false, isString),
  cardinality: derivedFromRegisteredContribution((value) => value === 1),
  regionClaim: persisted(false, isStringLiteral(["shared", "exclusive"])),
  companionOf: persisted(false, isObject),
  sessionId: persisted(false, isString),
  chatBinding: persisted(false, isChatPaneBinding),
  paneContextBinding: persisted(false, isPaneContextBinding),
  contextScopeBinding: persisted(false, isContextScopeBinding),
  terminalBinding: persisted(false, isTerminalPaneBinding),
  associations: persisted(false, isArray),
  extensionId: persisted(false, isString),
  extensionSurfaceId: persisted(false, isString),
  params: persisted(false, isObject),
  exit: persisted(false, isObject),
  headerInset: persisted(false, isStringLiteral(["offset", "under"])),
  ownsHeader: persisted(false, isBoolean),
  presentation: persisted(false, isStringLiteral(["chat", "view"])),
  detachable: derivedFromSurfaceKind(isBoolean),
  // a deliberate tab-in, kept across a restore (older builds ignore it).
  tabbedIn: persisted(false, isBoolean),
  remappedFromSurfaceId: persisted(false, isString),
} satisfies Record<keyof SurfaceInstance, RehydrationPolicy>;

export const SURFACE_REHYDRATION_STRUCTURAL_ONLY_DENYLIST = [
  "contents",
  "messages",
  "streamText",
  "toolOutput",
  "scrollHeight",
] as const;

export const SURFACE_REHYDRATION_LEGACY_NORMALIZERS = [
  "right-default-split-tabs",
  "bottom-shell-only-dock-close",
] as const;

export type SurfaceRehydrationSchema = {
  schemaVersion: 2;
  fields: typeof SURFACE_REHYDRATION_FIELDS;
  structuralOnlyDenylist: typeof SURFACE_REHYDRATION_STRUCTURAL_ONLY_DENYLIST;
  legacyNormalizers: typeof SURFACE_REHYDRATION_LEGACY_NORMALIZERS;
};

export const SURFACE_REHYDRATION_SCHEMA: SurfaceRehydrationSchema = {
  schemaVersion: 2,
  fields: SURFACE_REHYDRATION_FIELDS,
  structuralOnlyDenylist: SURFACE_REHYDRATION_STRUCTURAL_ONLY_DENYLIST,
  legacyNormalizers: SURFACE_REHYDRATION_LEGACY_NORMALIZERS,
};
