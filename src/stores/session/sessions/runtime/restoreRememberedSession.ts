type RestoreRememberedActiveSessionDeps = {
  currentSessionId: () => string | null;
  loadSession: (sessionId: string) => Promise<unknown>;
  locationSearch?: string;
  readRememberedActiveSessionId: () => string | null;
};

export async function restoreRememberedActiveSessionOnBoot({
  currentSessionId,
  loadSession,
  locationSearch,
  readRememberedActiveSessionId,
}: RestoreRememberedActiveSessionDeps): Promise<boolean> {
  if (!shouldRestoreRememberedActiveSession(locationSearch)) return false;
  if (currentSessionId()) return false;
  const remembered = readRememberedActiveSessionId();
  if (!remembered) return false;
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
