/** Why a program refused to answer until somebody does something about its account. */
export type SignInRefusal = "sign_in" | "expired" | "invalid_key" | "no_credit";

const REASON: Record<string, SignInRefusal> = {
  expired: "expired", provider_key_expired: "expired",
  no_credit: "no_credit", provider_no_credit: "no_credit",
  invalid_key: "invalid_key", provider_invalid_key: "invalid_key",
  sign_in_required: "sign_in",
};

/**
 * Reads the refusal out of what Nexus answered. A newer Nexus names the reason
 * (`"code":"provider_key_expired"`, `auth_reason=expired`); an older one only says that the
 * operator has to act. The answer reaches Lens cut to 200 characters, so nothing here
 * relies on its end.
 */
export function signInRefusal(answer: string): SignInRefusal | null {
  const text = answer.replaceAll('\\"', '"');
  const named = /"code":\s*"(provider_(?:key_expired|no_credit|invalid_key))"|\bauth_reason=(expired|no_credit|invalid_key|sign_in_required)\b/.exec(text);
  if (named) return REASON[(named[1] ?? named[2])!]!;
  if (/harness\.auth\.sign_in_required|needs?[ _-]?setup|waiting (?:for|on) (?:a )?setup|complete (?:the )?setup/i.test(text)) return "sign_in";
  // ACP -32000 is auth_required. Other operator actions include billing and permissions.
  if (/HarnessId\("[a-z]+"\) operator action required .*\((?:401|auth_?required|unauthorized|invalid_?api_?key|acp error code (?:-32000|401))\b/i.test(text)) return "sign_in";
  if (/\b(?:invalid|incorrect|wrong) (?:x-)?api[ -]?key\b/i.test(text)) return "invalid_key";
  if (/gateway|nexus sign[ -]?in|sign in to nexus/i.test(text)) return null;
  return /(?:setup|sign[ _-]?in|log[ _-]?in|authentication)[ _-](?:is )?required|not (?:logged|signed) in|openai authentication failed|please (?:sign|log) in/i.test(text)
    ? "sign_in" : null;
}

/** One sentence. `keys`: this Nexus takes keys for the program, which only OpenCode has. */
export function refusalText(why: SignInRefusal, program: string, to: "start" | "continue", keys = false): string {
  switch (why) {
    case "expired": return keys ? `Your ${program} key or sign-in has expired.` : `Your sign-in to ${program} has expired.`;
    case "invalid_key": return keys ? `${program} does not accept the key it has.` : `${program} does not accept your sign-in any more.`;
    case "no_credit": return `There is no credit left on your ${program} account.`;
    case "sign_in": return keys ? `${program} needs a key or an account to ${to} this chat.` : `Sign in to ${program} to ${to} this chat.`;
  }
}
