// Provider logo glyphs — inline SVG components, all using currentColor
// so they pick up the surrounding text color and tone with the theme.
//
// SVGs adapted from warp's bundled assets
// (Projects/Research/warp/app/assets/bundled/svg/{claude,openai,gemini_cli,opencode}.svg)
// with fill swapped from #FF0000 to currentColor.
//
// Gemini's CLI star + the OpenCode mark are added directly so we cover
// every provider family Lens currently supports without an external
// asset dependency.

interface LogoProps {
  size?: number;
  className?: string;
}

function ClaudeCodeMark({ size = 14, className }: LogoProps) {
  // Claude Code (anthropic-oauth) — colored variant of the Claude Code
  // brand mark. Keeps the canonical D97757 fill, ignores currentColor,
  // since the orange is part of the brand identity.
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fillRule="evenodd"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <path
        clipRule="evenodd"
        d="M20.998 10.949H24v3.102h-3v3.028h-1.487V20H18v-2.921h-1.487V20H15v-2.921H9V20H7.488v-2.921H6V20H4.487v-2.921H3V14.05H0V10.95h3V5h17.998v5.949zM6 10.949h1.488V8.102H6v2.847zm10.51 0H18V8.102h-1.49v2.847z"
        fill="#D97757"
      />
    </svg>
  );
}

function ClaudeMark({ size = 14, className }: LogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <path d="M4.71 15.96l4.71-2.65.08-.23-.08-.13h-.23l-.79-.05-2.7-.07-2.34-.1-2.27-.12-.57-.12L0 11.78l.05-.35.53-.32.69.06 1.51.1 2.28.16 1.65.1 2.45.25h.39l.05-.16-.1-.1-.1-.1-2.36-1.6-2.55-1.69-1.34-.97-.72-.49-.36-.46-.16-1.01.66-.72.88.06.22.06.89.69 1.91 1.48 2.49 1.83.36.3.15-.1.02-.07-.16-.27-1.36-2.45-1.45-2.49-.64-1.03-.17-.62a3 3 0 0 1-.1-.73l.74-1.01.41-.13.99.13.42.5.62 1.41 1 2.23 1.55 3.03.46.9.24.83.09.26h.16v-.15l.13-1.7.24-2.1.23-2.69.08-.76.38-.91.74-.49.59.28.48.69-.07.44-.29 1.85-.56 2.91-.36 1.94h.21l.24-.24.98-1.31 1.65-2.07.73-.82.85-.91.55-.43h1.03l.76 1.13-.34 1.17-1.06 1.35-.88 1.14-1.27 1.7-.79 1.36.07.11.19-.02 2.85-.61 1.54-.28 1.84-.32.83.39.09.4-.33.81-1.97.49-2.31.46-3.43.81-.04.04.05.06 1.55.15.66.04h1.62l3.02.22.79.52.47.64-.08.49-1.21.62-1.64-.39-3.83-.91-1.31-.33h-.18v.11l1.09 1.07 2 1.81 2.51 2.33.13.58-.32.45-.34-.05-2.2-1.66-.85-.75-1.92-1.62h-.13v.17l.44.65 2.34 3.52.12 1.08-.17.35-.61.21-.67-.12-1.37-1.92-1.41-2.17-1.14-1.94-.14.08-.67 7.26-.32.37-.73.28-.61-.46-.32-.75.32-1.48.39-1.92.32-1.53.29-1.9.17-.63-.01-.04-.14.02-1.43 1.97-2.18 2.94-1.72 1.85-.41.16-.72-.37.07-.66.4-.59 2.39-3.04 1.44-1.88.93-1.09v-.16h-.05l-6.34 4.12-1.13.15-.49-.46.06-.75.23-.24 1.91-1.31z" />
    </svg>
  );
}

function OpenAIMark({ size = 14, className }: LogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <path d="M22.28 9.82a5.78 5.78 0 0 0-.51-4.91 6.13 6.13 0 0 0-6.51-2.91 6.04 6.04 0 0 0-4.53-2.01 6.13 6.13 0 0 0-5.81 4.18 5.93 5.93 0 0 0-3.94 2.9 6.13 6.13 0 0 0 .76 7.13 5.79 5.79 0 0 0 .49 4.83 6.16 6.16 0 0 0 6.6 2.93 5.93 5.93 0 0 0 4.5 2.01 6.13 6.13 0 0 0 5.85-4.21 5.93 5.93 0 0 0 3.94-2.91 6.05 6.05 0 0 0-.84-7.04zm-9.02 12.6a4.5 4.5 0 0 1-2.88-1.04l.14-.08 4.78-2.76c.24-.13.39-.4.39-.66v-6.74l2.02 1.17a.07.07 0 0 1 .04.06v5.58a4.5 4.5 0 0 1-4.49 4.47zM3.6 18.3a4.5 4.5 0 0 1-.54-3.01l.14.08 4.78 2.76a.78.78 0 0 0 .79 0l5.84-3.37v2.33a.07.07 0 0 1-.03.06l-4.84 2.79a4.5 4.5 0 0 1-6.14-1.65zM2.34 7.9a4.49 4.49 0 0 1 2.36-1.97V11.6c0 .27.15.53.39.66l5.81 3.36-2.02 1.17a.07.07 0 0 1-.07 0L3.99 14a4.5 4.5 0 0 1-1.65-6.14zm16.6 3.85L13.1 8.36l2.02-1.17a.07.07 0 0 1 .07 0l4.83 2.79a4.5 4.5 0 0 1-.69 8.12V12.42a.79.79 0 0 0-.4-.67zm2.01-3.02-.14-.08-4.77-2.78a.78.78 0 0 0-.79 0L9.41 9.23V6.9a.07.07 0 0 1 .03-.06l4.83-2.79a4.5 4.5 0 0 1 6.68 4.66zM8.3 12.86 6.28 11.7a.07.07 0 0 1-.04-.06v-5.6a4.5 4.5 0 0 1 7.38-3.5l-.14.07-4.77 2.79a.79.79 0 0 0-.4.67zm1.1-2.36 2.6-1.5 2.6 1.5V13.5l-2.6 1.5-2.6-1.5z" />
    </svg>
  );
}

function GeminiMark({ size = 14, className }: LogoProps) {
  // Google's Gemini sparkle — a 4-point star with elongated upper/lower
  // points. Drawn directly so it reads as Gemini, not the warp
  // gemini_cli terminal icon.
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <path d="M12 2c.4 4.6 2.4 6.6 7 7-4.6.4-6.6 2.4-7 7-.4-4.6-2.4-6.6-7-7 4.6-.4 6.6-2.4 7-7z" />
    </svg>
  );
}

function CodexMark({ size = 14, className }: LogoProps) {
  // Official Codex brand mark — scalloped cloud with `> _` cutout
  // built into the path's even-odd fill rule. Sourced from the user-
  // provided codex.svg.
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      fillRule="evenodd"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <path
        clipRule="evenodd"
        d="M8.086.457a6.105 6.105 0 013.046-.415c1.333.153 2.521.72 3.564 1.7a.117.117 0 00.107.029c1.408-.346 2.762-.224 4.061.366l.063.03.154.076c1.357.703 2.33 1.77 2.918 3.198.278.679.418 1.388.421 2.126a5.655 5.655 0 01-.18 1.631.167.167 0 00.04.155 5.982 5.982 0 011.578 2.891c.385 1.901-.01 3.615-1.183 5.14l-.182.22a6.063 6.063 0 01-2.934 1.851.162.162 0 00-.108.102c-.255.736-.511 1.364-.987 1.992-1.199 1.582-2.962 2.462-4.948 2.451-1.583-.008-2.986-.587-4.21-1.736a.145.145 0 00-.14-.032c-.518.167-1.04.191-1.604.185a5.924 5.924 0 01-2.595-.622 6.058 6.058 0 01-2.146-1.781c-.203-.269-.404-.522-.551-.821a7.74 7.74 0 01-.495-1.283 6.11 6.11 0 01-.017-3.064.166.166 0 00.008-.074.115.115 0 00-.037-.064 5.958 5.958 0 01-1.38-2.202 5.196 5.196 0 01-.333-1.589 6.915 6.915 0 01.188-2.132c.45-1.484 1.309-2.648 2.577-3.493.282-.188.55-.334.802-.438.286-.12.573-.22.861-.304a.129.129 0 00.087-.087A6.016 6.016 0 015.635 2.31C6.315 1.464 7.132.846 8.086.457zm-.804 7.85a.848.848 0 00-1.473.842l1.694 2.965-1.688 2.848a.849.849 0 001.46.864l1.94-3.272a.849.849 0 00.007-.854l-1.94-3.393zm5.446 6.24a.849.849 0 000 1.695h4.848a.849.849 0 000-1.696h-4.848z"
      />
    </svg>
  );
}

function OpenCodeMark({ size = 14, className }: LogoProps) {
  // Official OpenCode dark-square mark — frame in F1ECEC with a darker
  // inner square. Keeps brand colors since the contrast IS the mark.
  // viewBox cropped from the source 300x300 to 240x300 to drop the
  // empty left padding the original had.
  const maskId = `opencode-mask-${size}`;
  const clipId = `opencode-clip-${size}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="30 0 240 300"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden
    >
      <g clipPath={`url(#${clipId})`}>
        <mask
          id={maskId}
          style={{ maskType: "luminance" } as React.CSSProperties}
          maskUnits="userSpaceOnUse"
          x="30"
          y="0"
          width="240"
          height="300"
        >
          <path d="M270 0H30V300H270V0Z" fill="white" />
        </mask>
        <g mask={`url(#${maskId})`}>
          <path d="M210 240H90V120H210V240Z" fill="#4B4646" />
          <path d="M210 60H90V240H210V60ZM270 300H30V0H270V300Z" fill="#F1ECEC" />
        </g>
      </g>
      <defs>
        <clipPath id={clipId}>
          <rect x="30" width="240" height="300" fill="white" />
        </clipPath>
      </defs>
    </svg>
  );
}

const LOGOS: Record<string, React.FC<LogoProps>> = {
  // Default Anthropic = the Claude wordmark glyph. The oauth variant
  // (Claude Code extension) gets its own colored mark.
  anthropic: ClaudeMark,
  claude: ClaudeMark,
  "anthropic-oauth": ClaudeCodeMark,
  "claude-code": ClaudeCodeMark,
  openai: OpenAIMark,
  codex: CodexMark,
  "codex-oauth": CodexMark,
  gemini: GeminiMark,
  google: GeminiMark,
  "gemini-oauth": GeminiMark,
  opencode: OpenCodeMark,
  opencodego: OpenCodeMark,    // OpenCode Zen / opencodego provider variant
};

function extractFamily(providerKey: string): string {
  // Strip the model id (after `:`); keep the full provider prefix
  // (including `-oauth` suffix) so OAuth-backed extensions can map to
  // their own brand mark when distinct from the canonical sibling.
  const colon = providerKey.indexOf(":");
  return (colon === -1 ? providerKey : providerKey.slice(0, colon)).toLowerCase();
}

interface Props {
  providerKey: string;
  size?: number;
  className?: string;
}

export function ProviderLogo({ providerKey, size = 14, className }: Props) {
  const family = extractFamily(providerKey);
  const Logo = LOGOS[family];
  if (!Logo) return null;
  return <Logo size={size} className={className} />;
}
