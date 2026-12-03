import { isProviderLogoId } from "@/ui/components/ProviderLogo";

function logoFamily(key: string): string {
  const colon = key.indexOf(":");
  return (colon === -1 ? key : key.slice(0, colon)).toLowerCase();
}

const HARNESS_TO_LOGO: Readonly<Record<string, string>> = {
  claude: "claude",
  "claude-code": "claude",
  anthropic: "anthropic",
  codex: "openai",
  "codex-oauth": "openai",
  openai: "openai",
  gemini: "gemini",
  "gemini-cli": "gemini",
  "gemini-oauth": "gemini",
  opencode: "opencode",
  "opencode-go": "opencode",
};

export function hasProviderMark(key: string): boolean {
  return isProviderLogoId(logoFamily(key));
}

/** The mark for a model row or chip. Presentation only: a group key that
 * names a shipped mark wins; otherwise the maker is read off the model id
 * (agents list each model as its own group, such as `gemini-4-neon`), with an
 * optional harness/brand fallback for opaque model aliases. */
export function modelMarkKey(groupKey: string, modelId: string, fallbackBrand?: string): string {
  if (isProviderLogoId(logoFamily(groupKey))) return groupKey;
  const id = modelId.toLowerCase();
  if (/claude|opus|sonnet|haiku|fable/.test(id)) return "claude";
  if (/gemini/.test(id)) return "gemini";
  if (/(^|[/:])(gpt|o\d|codex|chatgpt)|gpt-/.test(id)) return "openai";
  if (fallbackBrand) {
    const family = logoFamily(fallbackBrand);
    const mapped = HARNESS_TO_LOGO[family] ?? family;
    if (isProviderLogoId(mapped)) return mapped;
  }
  return groupKey;
}
