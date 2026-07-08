import type { TerminalEndpointRef } from "@/ui/workbench/protocol/terminalBinding";

/**
 * A live terminal connection returned by a provider for one endpoint. The renderer feeds
 * `onOutput` bytes into the engine and forwards user input/resize back through `write`/`resize`.
 * Output may arrive chunked (the local Electron/Tauri event bridge caps payload size), so
 * consumers must treat each `onOutput` call as a fragment, not a full frame.
 */
export type TerminalConnection = {
  onOutput(listener: (data: string | Uint8Array) => void): () => void;
  write(data: string): void | Promise<void>;
  resize(cols: number, rows: number): void | Promise<void>;
  close(): void | Promise<void>;
};

export type TerminalProvider = {
  connect(endpoint: TerminalEndpointRef): Promise<TerminalConnection>;
};

const providers = new Map<string, TerminalProvider>();

export function registerTerminalProvider(
  providerId: string,
  provider: TerminalProvider,
): () => void {
  if (!providerId.startsWith("lens.plugins.")) {
    throw new Error(`Terminal provider id must be plugin-owned: ${providerId}`);
  }
  if (providers.has(providerId)) {
    throw new Error(`Terminal provider already registered: ${providerId}`);
  }
  providers.set(providerId, provider);
  return () => {
    if (providers.get(providerId) === provider) providers.delete(providerId);
  };
}

export async function connectTerminalEndpoint(
  endpoint: TerminalEndpointRef,
): Promise<TerminalConnection> {
  const provider = providers.get(endpoint.providerId);
  if (!provider) {
    throw new Error(`No terminal provider registered for ${endpoint.providerId}`);
  }
  return provider.connect(endpoint);
}

export function clearTerminalProvidersForTest(): void {
  providers.clear();
}
