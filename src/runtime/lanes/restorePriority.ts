// Local scheduling hint for the transport. Never sent to the host or used for authorization.
const foreground = new Set<string>();

export function markForegroundLane(event: string) {
  foreground.add(event);
  return () => foreground.delete(event);
}

export function isForegroundLane(event: string) {
  return foreground.has(event);
}
