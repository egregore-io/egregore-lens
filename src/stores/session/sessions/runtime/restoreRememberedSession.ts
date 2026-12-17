type RestoreRememberedActiveSessionDeps = {
  currentSessionId: () => string | null;
  loadSession: (sessionId: string) => Promise<unknown>;
  locationSearch?: string;
  readRememberedActiveSessionId: () => string | null;
  listSessions?: () => Promise<{ sessions: ReadonlyArray<{ id: string }> }>;
  forgetRememberedSession?: (sessionId: string) => void;
  clearLocalSessionCaches?: (sessionId: string) => void;
};

export async function restoreRememberedActiveSessionOnBoot({
  currentSessionId,
  loadSession,
  locationSearch,
  readRememberedActiveSessionId,
  listSessions,
  forgetRememberedSession,
  clearLocalSessionCaches,
}: RestoreRememberedActiveSessionDeps): Promise<boolean> {
  if (!shouldRestoreRememberedActiveSession(locationSearch)) return false;
  if (currentSessionId()) return false;
  const remembered = readRememberedActiveSessionId();
  if (!remembered) return false;
  if (listSessions) {
    let sessions: ReadonlyArray<{ id: string }> | null = null;
    try {
      const res = await listSessions();
      if (Array.isArray(res?.sessions)) {
        sessions = res.sessions;
      }
    } catch {
      // Transient backend startup/list failure: preserve the remembered session
      // ID and let loadSession handle validation when the backend is ready.
    }
    if (sessions !== null && !sessions.some((session) => session.id === remembered)) {
      forgetRememberedSession?.(remembered);
      clearLocalSessionCaches?.(remembered);
      return false;
    }
    if (currentSessionId()) return false;
  }
  await loadSession(remembered);
  return true;
}

export function shouldRestoreRememberedActiveSession(
  locationSearch = currentLocationSearch(),
): boolean {
  const params = new URLSearchParams(locationSearch);
  if (params.get("window") === "pane") return false;
  if (params.has("tiling-smoke")) return false;
  if (params.has("aux-lane-smoke")) return false;
  if (params.has("chat-sim")) return false;
  if (params.has("app-test")) return false;
  return true;
}

function currentLocationSearch(): string {
  if (typeof window === "undefined") return "";
  return window.location.search;
}
