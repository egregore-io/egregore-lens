/**
 * Nexus terminal provider — bridges the plugin terminal plane to the local
 * daemon terminal socket via the backend verbs + the `events:terminal` stream.
 *
 * connect(): terminal_attach -> subscribe ctx.events.on("terminal") filtered by
 * attachId -> decode base64 raw PTY bytes to Uint8Array in onOutput. write/resize/
 * close route through terminal_input/resize/detach. The DECODE lives here (not the
 * renderer): TerminalPane feeds whatever bytes onOutput delivers straight to Ghostty.
 * No observe_tail, no AG-UI text, no raw runtime listen (uses the typed ctx.events).
 */

import type {
  TerminalConnection,
  TerminalProvider,
} from "@/ui/terminal/provider/terminalProviderRegistry";
import type { TerminalEndpointRef } from "@/ui/workbench/protocol/terminalBinding";

export type NexusTerminalDeps = {
  backend: { invoke<T = unknown>(verb: string, args?: object): Promise<T> };
  events: { on(stream: "terminal", handler: (event: unknown) => void): () => void };
};

type TerminalOutputEvent = {
  attachId: string;
  seq: number;
  kind: "output" | "resize" | "exit" | "error";
  chunk?: string;
  message?: string;
  cols?: number;
  rows?: number;
};

const ATTACH_RETRY_DELAYS_MS = [250, 500, 1000, 1500, 2000, 2500, 2250];
const ATTACH_RETRY_MAX_MS = 10_000;

export function createNexusTerminalProvider(
  deps: NexusTerminalDeps,
): TerminalProvider {
  return {
    async connect(endpoint: TerminalEndpointRef): Promise<TerminalConnection> {
      const args = attachArgs(endpoint.endpointId);
      const { attachId } = await attachWithManifestRetry(deps, args);

      const outputListeners = new Set<(data: Uint8Array) => void>();
      const sizeListeners = new Set<(size: { cols: number; rows: number }) => void>();
      // The daemon declares the pty's authoritative size on attach (before the screen
      // snapshot). Buffer the latest so a listener subscribing after the frame still sees it.
      let declaredSize: { cols: number; rows: number } | null = null;
      const off = deps.events.on("terminal", (raw) => {
        const event = raw as TerminalOutputEvent;
        if (event.attachId !== attachId) return;
        if (event.kind === "output" && typeof event.chunk === "string") {
          const bytes = base64ToBytes(event.chunk);
          for (const listener of outputListeners) listener(bytes);
        } else if (
          event.kind === "resize" &&
          typeof event.cols === "number" &&
          typeof event.rows === "number"
        ) {
          declaredSize = { cols: event.cols, rows: event.rows };
          for (const listener of sizeListeners) listener(declaredSize);
        }
      });

      let closed = false;
      return {
        onOutput(listener) {
          const wrapped = (data: Uint8Array) => listener(data);
          outputListeners.add(wrapped);
          return () => outputListeners.delete(wrapped);
        },
        onSize(listener) {
          sizeListeners.add(listener);
          if (declaredSize) listener(declaredSize);
          return () => sizeListeners.delete(listener);
        },
        write(data: string) {
          if (closed) return;
          void deps.backend.invoke("terminal_input", {
            attachId,
            data: bytesToBase64(new TextEncoder().encode(data)),
          });
        },
        resize(cols: number, rows: number) {
          if (closed) return;
          void deps.backend.invoke("terminal_resize", { attachId, cols, rows });
        },
        close() {
          if (closed) return;
          closed = true;
          off();
          void deps.backend.invoke("terminal_detach", { attachId });
        },
      };
    },
  };
}

async function attachWithManifestRetry(
  deps: NexusTerminalDeps,
  args: ReturnType<typeof attachArgs>,
): Promise<{ attachId: string }> {
  let elapsed = 0;
  let attempt = 0;
  for (;;) {
    try {
      return await deps.backend.invoke<{ attachId: string }>("terminal_attach", args);
    } catch (error) {
      if (!isMissingManifestError(error) || elapsed >= ATTACH_RETRY_MAX_MS) {
        throw error;
      }
      const delay = Math.min(
        ATTACH_RETRY_DELAYS_MS[
          Math.min(attempt, ATTACH_RETRY_DELAYS_MS.length - 1)
        ]!,
        ATTACH_RETRY_MAX_MS - elapsed,
      );
      attempt += 1;
      elapsed += delay;
      await sleep(delay);
    }
  }
}

function isMissingManifestError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no live terminal|no PTY-backed runtime|manifest/i.test(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => globalThis.setTimeout(resolve, ms));
}

function attachArgs(endpointId: string): { name: string } | { expectedGatewayUrl: string; agentId: string; sessionId: string } {
  if (endpointId.startsWith("session:")) {
    const tuple: unknown = JSON.parse(endpointId.slice("session:".length));
    if (!Array.isArray(tuple) || tuple.length !== 3 || !tuple.every(value => typeof value === "string" && value.trim())) {
      throw new Error("Nexus terminal requires a Gateway, agent ID and session ID");
    }
    const [expectedGatewayUrl, agentId, sessionId] = tuple;
    return { expectedGatewayUrl, agentId, sessionId };
  }
  // Persisted legacy endpoints contain a name (with or without the agent: prefix).
  const name = endpointId.startsWith("agent:")
    ? endpointId.slice("agent:".length)
    : endpointId;
  const clean = name.trim();
  if (!clean) {
    throw new Error(`Nexus terminal requires an agent endpoint: ${endpointId}`);
  }
  return { name: clean };
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}
