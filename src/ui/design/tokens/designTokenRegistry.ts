import designTokenRegistryData from "./designTokenRegistry.json";

export type DesignTokenName =
  | `--lens-${string}`
  | `--app-${string}`
  | `--font-${string}`
  | "--default-font-family"
  | "--default-mono-font-family";

export type DesignTokenKind =
  | "color"
  | "surface"
  | "text"
  | "border"
  | "font"
  | "font-size"
  | "space"
  | "radius"
  | "elevation"
  | "motion"
  | "z-index"
  | "alias";

export type DesignTokenSource =
  | "foundation"
  | "appearance-runtime"
  | "foundation-and-runtime"
  | "alias";

export type DesignTokenBinding = {
  name: DesignTokenName;
  kind: DesignTokenKind;
  source: DesignTokenSource;
  foundationFiles: readonly string[];
  appearanceKeys: readonly string[];
  runtimeWriter: false | {
    file: "/home/developer/Projects/egregore-project/egregore-lens/src/lib/appearance.ts";
    function: "applyAppearanceSettings";
  };
  aliases: readonly DesignTokenName[];
  consumerScope: "app-wide" | "foundation-only";
};

export type DesignTokenRegistry = readonly DesignTokenBinding[];

export type DesignTokenRegistryData = {
  auditRoots: readonly string[];
  foundationRoots: readonly string[];
  legacySemanticAliasRoots: readonly string[];
  legacySemanticAliases: readonly string[];
  literalStyleAllowNote: "lens-style-allow";
  tokens: DesignTokenRegistry;
};

export const DESIGN_TOKEN_REGISTRY_DATA =
  designTokenRegistryData as DesignTokenRegistryData;

export const DESIGN_TOKEN_REGISTRY = DESIGN_TOKEN_REGISTRY_DATA.tokens;

export const DESIGN_TOKEN_NAMES = DESIGN_TOKEN_REGISTRY.map(
  (token) => token.name,
);

export const DESIGN_TOKEN_AUDIT_ROOTS =
  DESIGN_TOKEN_REGISTRY_DATA.auditRoots;

export const DESIGN_TOKEN_FOUNDATION_ROOTS =
  DESIGN_TOKEN_REGISTRY_DATA.foundationRoots;

export const DESIGN_TOKEN_LEGACY_SEMANTIC_ALIASES =
  DESIGN_TOKEN_REGISTRY_DATA.legacySemanticAliases;
