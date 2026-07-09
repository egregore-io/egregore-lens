import type { TerminalEndpointRef } from "@/ui/workbench/protocol";
import type {
  TerminalConnection,
  TerminalProvider,
} from "./terminalProviderRegistry";

export const LOCAL_ELECTRON_TERMINAL_PROVIDER_ID = "lens.plugins.local.terminal";
const TERMINAL_FRAME_EVENT = "terminal:frame";

type TerminalFrame = {
  attachId: string;
  kind: "output" | "exit" | "error";
  data?: string;
  message?: string;
};

type TerminalMetadata = {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
};

export function createElectronTerminalProvider(): TerminalProvider {
  return {
    async connect(endpoint: TerminalEndpointRef): Promise<TerminalConnection> {
      const bridge = window.lensElectron;
      if (
        !bridge?.terminalAttach ||
        !bridge.terminalInput ||
        !bridge.terminalResize ||
        !bridge.terminalDetach
      ) {
        throw new Error(
          "Electron terminal bridge is unavailable; node-pty terminals require the Electron main-process host.",
        );
      }

      const metadata = parseTerminalMetadata(endpoint.metadata);
      const { attachId } = await bridge.terminalAttach({
        endpointId: endpoint.endpointId,
        writable: endpoint.writable === true,
        resizePty: endpoint.resizePty === true,
        ...(metadata.command ? { command: metadata.command } : {}),
        ...(metadata.args ? { args: metadata.args } : {}),
        ...(metadata.cwd ? { cwd: metadata.cwd } : {}),
        ...(metadata.env ? { env: metadata.env } : {}),
      });
      const listeners = new Set<(data: string) => void>();
      const off = bridge.on<TerminalFrame>(TERMINAL_FRAME_EVENT, (frame) => {
        if (frame.attachId !== attachId) return;
        if (frame.kind === "output" && typeof frame.data === "string") {
          for (const listener of listeners) listener(frame.data);
        }
        if (frame.kind === "error") {
          throw new Error(frame.message ?? "Terminal PTY host error.");
        }
      });
      let closed = false;
      return {
        onOutput(listener) {
          const wrapped = (data: string) => listener(data);
          listeners.add(wrapped);
          return () => listeners.delete(wrapped);
        },
        write(data) {
          if (closed || endpoint.writable !== true) return;
          return bridge.terminalInput!(attachId, data);
        },
        resize(cols, rows) {
          if (closed || endpoint.resizePty !== true) return;
          return bridge.terminalResize!(attachId, cols, rows);
        },
        close() {
          if (closed) return;
          closed = true;
          listeners.clear();
          off();
          return bridge.terminalDetach!(attachId);
        },
      };
    },
  };
}

function parseTerminalMetadata(metadata: TerminalEndpointRef["metadata"]): TerminalMetadata {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return {};
  }
  const record = metadata as Record<string, unknown>;
  return {
    ...(typeof record.command === "string" && record.command.trim()
      ? { command: record.command.trim() }
      : {}),
    ...(Array.isArray(record.args) && record.args.every((arg) => typeof arg === "string")
      ? { args: record.args }
      : {}),
    ...(typeof record.cwd === "string" && record.cwd.trim()
      ? { cwd: record.cwd }
      : {}),
    ...(isStringRecord(record.env) ? { env: record.env } : {}),
  };
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((item) => typeof item === "string");
}
