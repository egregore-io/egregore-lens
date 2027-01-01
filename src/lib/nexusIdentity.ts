/** Only an address proved by local discovery or the same durable node can
 * stand for the bridge. A loopback port alone can lead to another computer. */
export function nexusAddress(address: string, localGateway?: string | null): string {
  const clean = address.trim().replace(/\/+$/, "");
  if (clean !== "bridge://local" || !localGateway) return clean;
  const local = localGateway.trim().replace(/\/+$/, "");
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(local) ? local : clean;
}

export function sameNexus(a: string | null | undefined, b: string | null | undefined, localGateway?: string | null): boolean {
  return !!a && !!b && nexusAddress(a, localGateway) === nexusAddress(b, localGateway);
}

export type AgentLocation = { agentId: string; local: boolean; sessionId?: string | null };

/** Only a current roster can connect an old local address to a bridge.
 * Never infer an alias for a whole Gateway, a peer, or a thread. */
export function localAgentAlias(
  saved: string, current: string | null | undefined,
  target: { agentId: string; node?: unknown; sessionId?: unknown },
  roster: readonly AgentLocation[],
): boolean {
  if (current !== "bridge://local" || target.node != null && target.node !== "" ||
      !target.agentId.trim() || nexusAddress("bridge://local", saved) === "bridge://local") return false;
  const matches = roster.filter(row => row.agentId === target.agentId);
  return matches.length === 1 && matches[0]!.local &&
    (target.sessionId == null || target.sessionId === matches[0]!.sessionId);
}
