/** Stands where a key was. The Python side writes the same words. */
export const KEY_REMOVED = "[key removed]";

// A provider may answer with the key it did not like, whole or shortened.
const KEY = new RegExp([
  String.raw`\b(?:sk|pk|rk|gsk|xai|hf|ghp|gho|ghu|glpat|nvapi)[-_][\w*.…-]{4,}`,
  String.raw`\bAIza[\w*.…-]{6,}`,
  String.raw`\beyJ[\w-]{8,}\.[\w.-]+`,
  // After a word like "token:" only what looks like a key counts: "authentication_failed" does not.
  String.raw`(\b(?:bearer|basic)\s+)(?=[\w+/=.-]*[\d*…])[\w*.…+/=-]{8,}`,
  String.raw`(\b(?:(?:api[ _-]?)?key|authorization|token|secret|password)\b[^\n:=]{0,24}[:=]\s*\\?["']?)(?=[\w+/=.-]*[\d*…])[\w*.…+/=-]{8,}`,
].join("|"), "gi");

export function withoutKeys(text: string): string {
  return text.replace(KEY, (_, scheme?: string, word?: string) => (scheme ?? word ?? "") + KEY_REMOVED);
}

/** For whatever reports an error: the same error, or one that says no more than that something was left out. */
export function errorWithoutKeys(error: unknown): unknown {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const clean = withoutKeys(text);
  return clean === text ? error : new Error(clean);
}
