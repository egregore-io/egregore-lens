/** A readable name for a reported model id when no session catalog names it.
 * Only well-known id shapes are rewritten; anything else is shown as given,
 * so an opaque id is never guessed at. */
const CLAUDE_FAMILY = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:[-.](\d{1,2}))?(?:-\d{8})?(?:\[[^\]]*\])?$/i;
const GPT = /^gpt-(\d+(?:\.\d+)?)(?:-(mini|nano|pro|codex))?$/i;

export function modelDisplayName(id: string): string {
  const trimmed = id.trim();
  const claude = CLAUDE_FAMILY.exec(trimmed);
  if (claude) {
    const family = claude[1].charAt(0).toUpperCase() + claude[1].slice(1).toLowerCase();
    return claude[3] !== undefined ? `${family} ${claude[2]}.${claude[3]}` : `${family} ${claude[2]}`;
  }
  const gpt = GPT.exec(trimmed);
  if (gpt) return `GPT-${gpt[1]}${gpt[2] ? ` ${gpt[2].charAt(0).toUpperCase()}${gpt[2].slice(1).toLowerCase()}` : ""}`;
  return trimmed || id;
}
