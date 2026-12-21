export function needsOversight(status: string): boolean {
  return status === "ready" || status === "oversight_ready";
}
