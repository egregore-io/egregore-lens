import type { UsageProvider } from "@/ports/usage/UsagePort";
import { ProviderLogo } from "@/ui/components/ProviderLogo";

/** Antigravity (agy) vector mark — matches HarnessIcon's apex glyph. */
function AgyMark({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4.5 19.5 12 4.5l7.5 15" />
      <path d="M7.5 14.5c2.2-1.8 6.8-1.8 9 0" />
    </svg>
  );
}

/** Z.ai / GLM vector mark — crisp geometric Z matching revision 27. */
function GlmMark({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 6h12L6 18h12" />
    </svg>
  );
}

/** Harness vendor SVG mark for the left-rail usage strip and Usage quick view
 * (B-069 / B-070). Never renders bare letter abbreviations. */
export function UsageProviderMark({
  provider,
  size = 13,
  monochrome = false,
}: {
  provider: UsageProvider;
  size?: number;
  monochrome?: boolean;
}) {
  let glyph: JSX.Element;
  if (provider === "claude") {
    glyph = <ProviderLogo providerKey="claude-code" size={size} />;
  } else if (provider === "codex") {
    glyph = <ProviderLogo providerKey="codex" size={size} />;
  } else if (provider === "opencode-go") {
    glyph = <ProviderLogo providerKey="opencode-go" size={size} />;
  } else if (provider === "agy") {
    glyph = <AgyMark size={size} />;
  } else {
    glyph = <GlmMark size={size} />;
  }

  return (
    <span
      className={`lens-usage-vendor-mark${monochrome ? " is-mono" : ""}`}
      data-provider={provider}
      aria-hidden="true"
    >
      {glyph}
    </span>
  );
}
