import type { TerminalEndpointRef } from "@/ui/workbench/protocol";
import type {
  TerminalConnection,
  TerminalExit,
  TerminalProvider,
} from "./terminalProviderRegistry";

export const LOCAL_ELECTRON_TERMINAL_PROVIDER_ID = "lens.plugins.local.terminal";
const TERMINAL_FRAME_EVENT = "terminal:frame";
const OPERATOR_RUN_ENDPOINT_PREFIX = "local-run:";
const SESSION_SHELL_ENDPOINT_PREFIX = "local-session-shell:";

type TerminalFrame = {
  attachId: string;
  kind: "output" | "exit" | "error";
  data?: string;
  message?: string;
  exitCode?: number | null;
  signal?: number | null;
};

/**
 * Local shells are spawned by Lens main from a named profile (T-975 L1): the renderer names
 * the profile and the folder, never the program, argv or env. `writable`/`resizePty` stay
 * pane-side gates only; main decides its own authority.
 */
const LOCAL_SHELL_PROFILE = "user-shell";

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

      if (endpoint.endpointId.startsWith(OPERATOR_RUN_ENDPOINT_PREFIX)) {
        throw new Error("This old Run pane is retired. Open your Shell drawer instead.");
      }
      const metadata = terminalMetadata(endpoint.metadata);
      const cwd = terminalCwd(metadata);
      // Main validates session keys in the reserved namespace. Unlike the legacy
      // project Shell key, they identify a prompt independently of its startup folder.
      const operatorDrawer =
        endpoint.providerId === LOCAL_ELECTRON_TERMINAL_PROVIDER_ID &&
        (endpoint.endpointId === (cwd ? `local-shell:${cwd}` : "local-shell") ||
          endpoint.endpointId.startsWith(SESSION_SHELL_ENDPOINT_PREFIX)) &&
        metadata?.operatorDrawer === true;
      const { attachId } = await bridge.terminalAttach({
        endpointId: endpoint.endpointId,
        profile: LOCAL_SHELL_PROFILE,
        ...(cwd ? { cwd } : {}),
        ...(operatorDrawer ? { operatorDrawer: true } : {}),
      });
      const listeners = new Set<(data: string) => void>();
      const exitListeners = new Set<(exit: TerminalExit) => void>();
      let exit: TerminalExit | null = null;
      const off = bridge.on<TerminalFrame>(TERMINAL_FRAME_EVENT, (frame) => {
        if (frame.attachId !== attachId || exit) return;
        if (frame.kind === "output" && typeof frame.data === "string") {
          for (const listener of listeners) listener(frame.data);
        }
        if (frame.kind === "error") {
          throw new Error(frame.message ?? "Terminal PTY host error.");
        }
        if (operatorDrawer && frame.kind === "exit") {
          exit = {
            exitCode: Number.isSafeInteger(frame.exitCode) ? frame.exitCode! : null,
            signal: Number.isSafeInteger(frame.signal) && frame.signal! > 0 ? frame.signal! : null,
          };
          for (const listener of exitListeners) listener(exit);
        }
      });
      let closed = false;
      return {
        ...(operatorDrawer && endpoint.endpointId.startsWith(SESSION_SHELL_ENDPOINT_PREFIX)
          ? { operatorShellAttachId: attachId }
          : {}),
        ...(operatorDrawer ? {
          onExit(listener: (value: TerminalExit) => void) {
            exitListeners.add(listener);
            if (exit) listener(exit);
            return () => exitListeners.delete(listener);
          },
        } : {}),
        onOutput(listener) {
          const wrapped = (data: string) => listener(data);
          listeners.add(wrapped);
          return () => listeners.delete(wrapped);
        },
        write(data) {
          if (closed || exit || endpoint.writable !== true) return;
          return bridge.terminalInput!(attachId, data);
        },
        resize(cols, rows) {
          if (closed || exit || endpoint.resizePty !== true) return;
          return bridge.terminalResize!(attachId, cols, rows);
        },
        close() {
          if (closed) return;
          closed = true;
          listeners.clear();
          exitListeners.clear();
          off();
          return bridge.terminalDetach!(attachId);
        },
      };
    },
  };
}

function terminalMetadata(metadata: TerminalEndpointRef["metadata"]): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  return metadata as Record<string, unknown>;
}

function terminalCwd(metadata: Record<string, unknown> | null): string | null {
  const cwd = metadata?.cwd;
  return typeof cwd === "string" && cwd.trim() ? cwd : null;
}
