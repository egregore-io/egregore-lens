import type { SessionMeta } from "@/transport/bridge/sessionRuntimeBridge";

export function initialWritableSession(
  sessions: SessionMeta[],
): SessionMeta | undefined {
  return (
    sessions.find(
      (session) => session.is_current && session.branch_kind !== "auxiliary",
    ) ??
    sessions.find((session) => session.is_current) ??
    sessions.find((session) => session.branch_kind !== "auxiliary") ??
    sessions[0]
  );
}

export function currentBackendSession(
  sessions: SessionMeta[],
): SessionMeta | undefined {
  return sessions.find((session) => session.is_current);
}

export function shouldIgnoreBackendCurrentSession(
  frontendSessionId: string | null,
  backendSessionId: string | null,
) {
  return Boolean(frontendSessionId && backendSessionId !== frontendSessionId);
}
