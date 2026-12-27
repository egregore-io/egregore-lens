const KNOWN: readonly (readonly [RegExp, string])[] = [
  [/liveness probe|heartbeat|timed? ?out|timeout|ETIMEDOUT/i, "It does not answer. It may be off, asleep or without internet."],
  [/ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|socket hang up|ECONNRESET/i, "Its address does not answer. It may be off, or Nexus does not run there."],
  [/node_(?:id|name)_(?:mismatch|conflict)/i, "Another computer already uses this name or identity. Remove the link and invite it again."],
  [/revoked|unauthori[sz]ed|forbidden|invalid token|authentication|\b40[13]\b/i, "It does not accept this link any more. Remove the link and invite it again."],
  [/slot or session unavailable/i, "It is not connected to the relay now. It may be off, or Nexus does not run there."],
  [/rate limited|buffer overflow/i, "The relay is busy. Nexus tries again by itself."],
  [/or older|protocol|unsupported version/i, "It runs a version of Nexus that is too old for this one. Update it there, then link it again."],
  [/certificate|self.signed|\bTLS\b|\bSSL\b/i, "Its address has no valid certificate."],
];

/** Why a linked computer could not connect, in plain words; null where Nexus gives no reason. */
export function linkErrorWords(lastError: string | null | undefined): string | null {
  const raw = lastError?.trim();
  if (!raw) return null;
  // What Nexus writes can hold a code, a token or an address: only words of our own are shown.
  return KNOWN.find(([pattern]) => pattern.test(raw))?.[1]
    ?? "The connection failed for a reason Lens does not know. It stands in the Nexus log.";
}
