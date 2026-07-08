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
  kind: "output" | "exit" | "error";
  chunk?: string;
  message?: string;
};

export function createNexusTerminalProvider(
  deps: NexusTerminalDeps,
): TerminalProvider {
  return {
    async connect(endpoint: TerminalEndpointRef): Promise<TerminalConnection> {
      const name = agentFromEndpoint(endpoint.endpointId);
      const { attachId } = await deps.backend.invoke<{ attachId: string }>(
        "terminal_attach",
        { name },
      );

      const outputListeners = new Set<(data: Uint8Array) => void>();
      const off = deps.events.on("terminal", (raw) => {
        const event = raw as TerminalOutputEvent;
        if (event.attachId !== attachId) return;
        if (event.kind === "output" && typeof event.chunk === "string") {
          const bytes = base64ToBytes(event.chunk);
          for (const listener of outputListeners) listener(bytes);
        }
      });

      let closed = false;
      return {
        onOutput(listener) {
          const wrapped = (data: Uint8Array) => listener(data);
          outputListeners.add(wrapped);
          return () => outputListeners.delete(wrapped);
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

/** Endpoint ids are `<agent>` or `agent:<agent>`; resolve the agent name loudly. */
function agentFromEndpoint(endpointId: string): string {
  const name = endpointId.startsWith("agent:")
    ? endpointId.slice("agent:".length)
    : endpointId;
  const clean = name.trim();
  if (!clean) {
    throw new Error(`Nexus terminal requires an agent endpoint: ${endpointId}`);
  }
  return clean;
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
