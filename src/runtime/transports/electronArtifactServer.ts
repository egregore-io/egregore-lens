export type ArtifactServerScope = "lens" | "project";

export type ArtifactRootRegistration = Readonly<{
  scope: ArtifactServerScope;
  root: string;
  port: number;
}>;

export type LocalhostTrackerEntry = Readonly<{
  port: number;
  owner: string;
  purpose: string;
  pid: number | null;
}>;

export async function registerArtifactRoot(
  scope: ArtifactServerScope,
  rootPath: string,
): Promise<ArtifactRootRegistration> {
  const bridge = window.lensElectron?.registerArtifactRoot;
  if (!bridge) throw new Error("Electron artifact server bridge is not available.");
  return bridge(scope, rootPath);
}

export async function artifactUrlForPath(
  scope: ArtifactServerScope,
  filePath: string,
  rootPath?: string,
): Promise<string> {
  const bridge = window.lensElectron?.artifactUrlForPath;
  if (!bridge) throw new Error("Electron artifact server bridge is not available.");
  return rootPath !== undefined ? bridge(scope, filePath, rootPath) : bridge(scope, filePath);
}

export async function listArtifactRoots(
  scope: ArtifactServerScope,
): Promise<ArtifactRootRegistration[]> {
  const bridge = window.lensElectron?.listArtifactRoots;
  if (!bridge) return [];
  return bridge(scope);
}

export async function registerLocalhost(
  entry: Omit<LocalhostTrackerEntry, "pid"> & { pid?: number | null },
): Promise<LocalhostTrackerEntry> {
  const bridge = window.lensElectron?.registerLocalhost;
  if (!bridge) throw new Error("Electron localhost tracker bridge is not available.");
  return bridge(entry);
}

export async function unregisterLocalhost(port: number): Promise<void> {
  await window.lensElectron?.unregisterLocalhost?.(port);
}

export async function listLocalhost(): Promise<LocalhostTrackerEntry[]> {
  return window.lensElectron?.listLocalhost?.() ?? [];
}
