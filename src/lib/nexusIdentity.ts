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
