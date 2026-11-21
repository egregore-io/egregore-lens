import type { LogoMark, LogoProps } from "@/data/providers/_types";

// Loader for per-provider brand marks. Each `src/data/providers/**/<key>.tsx`
// default-exports a React SVG component. Vite's eager glob discovers them at
// build time so adding a new provider is just dropping a file into a provider
// group — no edits here.

const modules = import.meta.glob<{ default: LogoMark }>(
  "../../data/providers/**/*.tsx",
  { eager: true },
);

const REGISTRY: Record<string, LogoMark> = (() => {
  const out: Record<string, LogoMark> = {};
  for (const [path, mod] of Object.entries(modules)) {
    const file = path.split("/").pop() ?? "";
    if (file.startsWith("_")) continue; // skip _types.ts and friends
    const key = file.replace(/\.tsx?$/, "").toLowerCase();
    out[key] = mod.default;
  }
  return out;
})();

/**
 * Exact-id membership in the shipped provider mark registry (no case folding,
 * no `:model` stripping). Hosts validate a presentation mark id with this
 * BEFORE rendering `ProviderLogo`, so the legacy family extraction below can
 * never widen a closed mark-id set.
 */
export function isProviderLogoId(id: unknown): id is string {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(REGISTRY, id);
}

function extractFamily(providerKey: string): string {
  // Strip the model id (after `:`); keep the full provider prefix
  // (including `-oauth`) so OAuth-backed extensions can map to their own
  // brand mark distinct from the canonical sibling.
  const colon = providerKey.indexOf(":");
  return (colon === -1 ? providerKey : providerKey.slice(0, colon)).toLowerCase();
}

interface Props extends LogoProps {
  providerKey: string;
}

export function ProviderLogo({ providerKey, size = 14, className }: Props) {
  const family = extractFamily(providerKey);
  const Logo = REGISTRY[family];
  if (!Logo) return null;
  return <Logo size={size} className={className} />;
}
