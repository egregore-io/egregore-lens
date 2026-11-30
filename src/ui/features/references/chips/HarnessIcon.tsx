import { Bot } from "lucide-react";
import { ProviderLogo } from "@/ui/components/ProviderLogo";

const HARNESS_LABELS: Readonly<Record<string, string>> = {
  agy: "Antigravity",
  antigravity: "Antigravity",
  claude: "Claude Code",
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  hermes: "Hermes",
  gemini: "Gemini",
  "gemini-cli": "Gemini",
  pi: "Pi",
  egregore: "Egregore",
};

export function formatHarnessLabel(harness: string | null | undefined): string | null {
  const raw = harness?.trim();
  if (!raw) return null;
  return HARNESS_LABELS[raw.toLowerCase()] ?? raw;
}

function normalizeHarness(harness: string): string {
  const lower = harness.trim().toLowerCase();
  if (lower === "antigravity" || lower === "agy") return "agy";
  if (lower === "claude" || lower === "claude-code") return "claude";
  if (lower === "codex" || lower === "codex-oauth") return "codex";
  if (lower === "opencode" || lower === "opencode-go") return "opencode";
  if (lower === "gemini" || lower === "gemini-cli" || lower === "gemini-oauth") return "gemini";
  return lower;
}

/** Antigravity (agy) icon mark — stylized 'A' apex glyph. */
function AgyMark({ size = 14 }: { size?: number }) {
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

/** Hermes icon mark — caduceus / mercury glyph. */
function HermesMark({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 3.5a4 4 0 0 0 8 0" />
      <circle cx="12" cy="11" r="4" />
      <path d="M12 15v6M9.5 18.5h5" />
    </svg>
  );
}

/** Renders the agent harness icon (no text word) with accessible label/tooltip. */
export function HarnessIcon({
  harness,
  size = 14,
}: {
  harness: string | null | undefined;
  size?: number;
}) {
  const label = formatHarnessLabel(harness);
  if (!label || !harness) return null;
  const kind = normalizeHarness(harness);

  let icon: JSX.Element;
  if (kind === "claude") {
    icon = <ProviderLogo providerKey="claude-code" size={size} />;
  } else if (kind === "codex") {
    icon = <ProviderLogo providerKey="codex" size={size} />;
  } else if (kind === "opencode") {
    icon = <ProviderLogo providerKey="opencode" size={size} />;
  } else if (kind === "gemini") {
    icon = <ProviderLogo providerKey="gemini" size={size} />;
  } else if (kind === "agy") {
    icon = <AgyMark size={size} />;
  } else if (kind === "hermes") {
    icon = <HermesMark size={size} />;
  } else if (kind === "pi") {
    icon = (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M5 7h14M9 7v11M15 7v8a3 3 0 0 0 3 3" />
      </svg>
    );
  } else if (kind === "egregore") {
    icon = (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 3 20 12 12 21 4 12Z" />
      </svg>
    );
  } else {
    icon = <Bot size={size} aria-hidden="true" />;
  }

  return (
    <span
      className="lens-peek-harness"
      role="img"
      aria-label={label}
      title={label}
      data-harness={kind}
    >
      {icon}
    </span>
  );
}
