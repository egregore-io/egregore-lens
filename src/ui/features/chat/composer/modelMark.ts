import { isProviderLogoId } from "@/ui/components/ProviderLogo";

function logoFamily(key: string): string {
  const colon = key.indexOf(":");
  return (colon === -1 ? key : key.slice(0, colon)).toLowerCase();
}

/** The mark for a model row or chip. Presentation only: a group key that
 * names a shipped mark wins; otherwise the maker is read off the model id
 * (agents list each model as its own group, such as `gemini-4-neon`). */
export function modelMarkKey(groupKey: string, modelId: string): string {
  if (isProviderLogoId(logoFamily(groupKey))) return groupKey;
  const id = modelId.toLowerCase();
  if (/claude|opus|sonnet|haiku/.test(id)) return "claude";
  if (/gemini/.test(id)) return "gemini";
  if (/(^|[/:])(gpt|o\d|codex|chatgpt)|gpt-/.test(id)) return "openai";
  return groupKey;
}
