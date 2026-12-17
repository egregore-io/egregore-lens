import {
  hmrCanReplaceRegistrations,
  warnHmrReplacement,
} from "@/lib/hmrRegistry";
import type { TerminalEndpointRef } from "@/ui/workbench/protocol/terminalBinding";

export type TerminalExit = Readonly<{ exitCode: number | null; signal: number | null }>;

/**
 * A live terminal connection returned by a provider for one endpoint. The renderer feeds
 * `onOutput` bytes into the engine and forwards user input/resize back through `write`/`resize`.
 * Output may arrive chunked (the local Electron/Tauri event bridge caps payload size), so
 * consumers must treat each `onOutput` call as a fragment, not a full frame.
 */
/** Provenance of an output fragment. `history` marks replayed scrollback, not live output. */
export type TerminalOutputMeta = { history?: boolean };

export type TerminalConnection = {
  /** Fresh connections supply a current screen. Live-only streams cannot be cached or restarted. */
  replayStrategy?: "fresh-connection" | "live-only";
  /** Exact native attachment for a session-owned operator Shell only. */
  operatorShellAttachId?: string;
  /**
   * `meta.history` marks replayed scrollback: it is painted, but terminal query replies it
   * provokes are never written back to the live endpoint.
   */
  onOutput(listener: (data: string | Uint8Array, meta?: TerminalOutputMeta) => void): () => void;
  /**
   * The endpoint's AUTHORITATIVE pty size, declared by the owning side (the nexus daemon
   * sends it on attach, before the screen snapshot). Optional — legacy providers never fire
   * it. When it fires, the render grid must adopt this size: a pane's fit is only a valid
   * grid size when the endpoint grants `resizePty` so the pty can be resized to match.
   */
  onSize?(listener: (size: { cols: number; rows: number }) => void): () => void;
  /** Optional authoritative end of a one-shot terminal, separate from its output bytes. */
  onExit?(listener: (exit: TerminalExit) => void): () => void;
  /** Optional runtime error channel surfaced by the terminal backend after attach. */
  onError?(listener: (message: string) => void): () => void;
  /** Arm a deferred output reader after size/output listeners are installed (C18 §9). */
  start?(): Promise<void>;
  write(data: string): void | Promise<void>;
  resize(cols: number, rows: number): void | Promise<void>;
  close(): void | Promise<void>;
};

export type TerminalProvider = {
  connect(endpoint: TerminalEndpointRef): Promise<TerminalConnection>;
};

const providers = new Map<string, TerminalProvider>();
const waiters = new Map<string, Set<(provider: TerminalProvider) => void>>();

// Restored terminal panes mount before lazily-activated plugins register
// their providers — and nothing else activates a plugin for a bare terminal
// pane. Plugin infra registers this hint so a connect for a missing provider
// can trigger the owning plugin's activation (core stays plugin-agnostic).
let activationHint: ((providerId: string) => void) | null = null;

export function setTerminalProviderActivationHint(
  hint: ((providerId: string) => void) | null,
): void {
  activationHint = hint;
}

// A persisted terminal pane can restore at boot BEFORE its plugin activates
// and registers the provider (hit live: a reloaded nexus agent terminal
// rendered "No terminal provider registered"). Connects wait this long for
// the registration before failing loudly.
const PROVIDER_WAIT_MS = 10_000;

export function registerTerminalProvider(
  providerId: string,
  provider: TerminalProvider,
): () => void {
  if (!providerId.startsWith("lens.plugins.")) {
    throw new Error(`Terminal provider id must be plugin-owned: ${providerId}`);
  }
  if (providers.has(providerId)) {
    // HMR re-runs plugin activation while this registry survives the swap. Replace
    // (loudly) in dev; the hard error stays for real double-registrations elsewhere.
    if (!hmrCanReplaceRegistrations()) {
      throw new Error(`Terminal provider already registered: ${providerId}`);
    }
    warnHmrReplacement("terminal-provider", providerId);
  }
  providers.set(providerId, provider);
  const pending = waiters.get(providerId);
  if (pending) {
    waiters.delete(providerId);
    for (const resolve of pending) resolve(provider);
  }
  return () => {
    if (providers.get(providerId) === provider) providers.delete(providerId);
  };
}

function waitForProvider(providerId: string): Promise<TerminalProvider | null> {
  return new Promise((resolve) => {
    const pending = waiters.get(providerId) ?? new Set();
    waiters.set(providerId, pending);
    const entry = (provider: TerminalProvider) => {
      clearTimeout(timer);
      resolve(provider);
    };
    const timer = setTimeout(() => {
      pending.delete(entry);
      resolve(null);
    }, PROVIDER_WAIT_MS);
    pending.add(entry);
  });
}

export async function connectTerminalEndpoint(
  endpoint: TerminalEndpointRef,
): Promise<TerminalConnection> {
  let provider = providers.get(endpoint.providerId);
  if (!provider) {
    try {
      activationHint?.(endpoint.providerId);
    } catch {
      // The hint is best-effort; the bounded wait below owns the failure.
    }
    // The hint may register synchronously — re-check before subscribing.
    provider =
      providers.get(endpoint.providerId) ??
      (await waitForProvider(endpoint.providerId)) ??
      undefined;
  }
  if (!provider) {
    throw new Error(
      `No terminal provider registered for ${endpoint.providerId} ` +
        `(waited ${PROVIDER_WAIT_MS}ms — plugin not activated?)`,
    );
  }
  return provider.connect(endpoint);
}

export function clearTerminalProvidersForTest(): void {
  providers.clear();
  waiters.clear();
  activationHint = null;
}
