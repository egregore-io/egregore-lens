import type { SessionMeta } from "@/runtime/types/sessions";

export function initialWritableSession(
  sessions: SessionMeta[],
  preferredSessionId?: string | null,
): SessionMeta | undefined {
  return (
    sessions.find((session) => session.id === preferredSessionId) ??
    sessions.find((session) => session.is_current) ??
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
