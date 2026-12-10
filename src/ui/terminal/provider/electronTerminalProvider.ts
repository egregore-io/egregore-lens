import type { TerminalEndpointRef } from "@/ui/workbench/protocol";
import type {
  TerminalConnection,
  TerminalExit,
  TerminalOutputMeta,
  TerminalProvider,
} from "./terminalProviderRegistry";

export const LOCAL_ELECTRON_TERMINAL_PROVIDER_ID = "lens.plugins.local.terminal";
const TERMINAL_FRAME_EVENT = "terminal:frame";
const OPERATOR_RUN_ENDPOINT_PREFIX = "local-run:";
const SESSION_SHELL_ENDPOINT_PREFIX = "local-session-shell:";

type TerminalFrame = {
  attachId: string;
  endpointId?: string;
  kind: "output" | "exit" | "error";
  data?: string;
  /** Main tags ring frames replayed on attach. */
  replay?: boolean;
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

/**
 * Output held before the consumer starts the connection, in UTF-8 bytes: the unit of main's
 * 1 MB per-endpoint replay ring (`Buffer.byteLength`). It holds at least a full ring and drops
 * the OLDEST bytes first (as the ring does), trimming inside a fragment when needed, so what
 * is kept is always a contiguous tail of the stream and never more than this many bytes, even
 * for a single oversized frame.
 */
export const ELECTRON_TERMINAL_BACKLOG_BYTES = 2_000_000;
/** Held fragments (adjacent fragments of one attach and provenance are merged). */
const ELECTRON_TERMINAL_BACKLOG_FRAGMENTS = 1024;

type HeldOutput = { attachId: string; data: string; bytes: number; history: boolean };

/** UTF-8 byte length of a JS string (lone surrogates count as U+FFFD, like TextEncoder). */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/** `value` without its first `dropBytes` UTF-8 bytes, rounded up to a whole code point. */
function utf8DropHead(value: string, dropBytes: number): { rest: string; dropped: number } {
  let dropped = 0;
  let i = 0;
  while (i < value.length && dropped < dropBytes) {
    const code = value.charCodeAt(i);
    if (code < 0x80) dropped += 1;
    else if (code < 0x800) dropped += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        dropped += 4;
        i += 1;
      } else dropped += 3;
    } else dropped += 3;
    i += 1;
  }
  return { rest: value.slice(i), dropped };
}

/** A byte- and fragment-bounded FIFO of output that keeps the newest contiguous tail. */
class HeldOutputQueue {
  private items: HeldOutput[] = [];
  private bytes = 0;

  push(attachId: string, data: string, history: boolean): void {
    if (!data) return;
    let bytes = utf8ByteLength(data);
    if (bytes > ELECTRON_TERMINAL_BACKLOG_BYTES) {
      // One fragment alone exceeds the budget: keep only its newest bytes.
      const trimmed = utf8DropHead(data, bytes - ELECTRON_TERMINAL_BACKLOG_BYTES);
      data = trimmed.rest;
      bytes -= trimmed.dropped;
      this.items = [];
      this.bytes = 0;
    }
    const last = this.items.at(-1);
    if (last && last.attachId === attachId && last.history === history) {
      last.data += data;
      last.bytes += bytes;
    } else {
      this.items.push({ attachId, data, bytes, history });
    }
    this.bytes += bytes;
    while (this.items.length > ELECTRON_TERMINAL_BACKLOG_FRAGMENTS) {
      this.bytes -= this.items.shift()!.bytes;
    }
    while (this.bytes > ELECTRON_TERMINAL_BACKLOG_BYTES) {
      const first = this.items[0]!;
      const excess = this.bytes - ELECTRON_TERMINAL_BACKLOG_BYTES;
      if (first.bytes <= excess) {
        this.items.shift();
        this.bytes -= first.bytes;
        continue;
      }
      const trimmed = utf8DropHead(first.data, excess);
      this.bytes -= trimmed.dropped;
      first.data = trimmed.rest;
      first.bytes -= trimmed.dropped;
    }
  }

  take(): HeldOutput[] {
    const items = this.items;
    this.items = [];
    this.bytes = 0;
    return items;
  }
}

/**
 * Main sends an attach's replay as `terminal:frame` events BEFORE the attach reply, so the
 * provider subscribes before invoking attach. Until the attach id is known, frames for this
 * endpoint are held; then only this attach's frames are kept, in arrival order (IPC order is
 * the PTY order: replay first, then live, each frame sent once). The connection is deferred:
 * held output reaches listeners when the consumer calls `start()` after installing them, and
 * flows straight through afterwards. Frames of any other attach are never delivered.
 *
 * Replayed scrollback is HISTORY and is delivered with `{ history: true }` so the pane paints
 * it without writing terminal query replies back to the live PTY. A frame is history when main
 * tags it `replay: true`, or when it arrived before the attach reply: main sends the replay
 * synchronously inside the attach call, and live PTY output can only follow the reply.
 */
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
        throw new Error("This old Run pane is retired. Open your Shell instead.");
      }
      const metadata = terminalMetadata(endpoint.metadata);
      const cwd = terminalCwd(metadata);
      // Main validates session keys in the reserved namespace. Unlike the legacy
      // project Shell key, they identify a prompt independently of its startup folder.
      const operatorDrawer =
        endpoint.providerId === LOCAL_ELECTRON_TERMINAL_PROVIDER_ID &&
        (endpoint.endpointId === (cwd ? `local-shell:${cwd}` : "local-shell") ||
          endpoint.endpointId === "local-shell" ||
          endpoint.endpointId.startsWith(SESSION_SHELL_ENDPOINT_PREFIX)) &&
        metadata?.operatorDrawer === true;
      const listeners = new Set<(data: string, meta?: TerminalOutputMeta) => void>();
      const exitListeners = new Set<(exit: TerminalExit) => void>();
      let exit: TerminalExit | null = null;
      // Output seen before the attach id is known (this endpoint only, any attach id).
      let early: HeldOutputQueue | null = new HeldOutputQueue();
      // This attach's output not yet delivered because the consumer has not started.
      const backlog = new HeldOutputQueue();
      let attachId: string | null = null;
      let started = false;
      let closed = false;

      const emit = (data: string, history: boolean) => {
        for (const listener of listeners) listener(data, history ? { history: true } : undefined);
      };
      const deliver = (ownId: string, data: string, history: boolean) => {
        if (closed || exit) return;
        if (!started) backlog.push(ownId, data, history);
        else emit(data, history);
      };

      const off = bridge.on<TerminalFrame>(TERMINAL_FRAME_EVENT, (frame) => {
        if (!frame || typeof frame !== "object") return;
        if (attachId === null) {
          if (!early || frame.endpointId !== endpoint.endpointId) return;
          if (frame.kind === "output" && typeof frame.data === "string" && typeof frame.attachId === "string") {
            // Before the reply every frame of this attach is its replay: history.
            early.push(frame.attachId, frame.data, true);
          }
          return;
        }
        if (frame.attachId !== attachId || exit) return;
        if (frame.kind === "output" && typeof frame.data === "string") {
          deliver(attachId, frame.data, frame.replay === true);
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

      try {
        ({ attachId } = await bridge.terminalAttach({
          endpointId: endpoint.endpointId,
          profile: LOCAL_SHELL_PROFILE,
          ...(cwd ? { cwd } : {}),
          ...(operatorDrawer ? { operatorDrawer: true } : {}),
        }));
      } catch (error) {
        off();
        throw error;
      }
      const ownAttachId: string = attachId!;
      const held = early?.take() ?? [];
      early = null;
      for (const item of held) {
        if (item.attachId === ownAttachId) deliver(ownAttachId, item.data, item.history);
      }
      return {
        ...(operatorDrawer && endpoint.endpointId.startsWith(SESSION_SHELL_ENDPOINT_PREFIX)
          ? { operatorShellAttachId: ownAttachId }
          : {}),
        ...(operatorDrawer ? {
          onExit(listener: (value: TerminalExit) => void) {
            exitListeners.add(listener);
            if (exit) listener(exit);
            return () => exitListeners.delete(listener);
          },
        } : {}),
        onOutput(listener) {
          const wrapped = (data: string, meta?: TerminalOutputMeta) => listener(data, meta);
          listeners.add(wrapped);
          return () => listeners.delete(wrapped);
        },
        async start() {
          if (started || closed) return;
          started = true;
          for (const item of backlog.take()) emit(item.data, item.history);
        },
        write(data) {
          if (closed || exit || endpoint.writable !== true) return;
          return bridge.terminalInput!(ownAttachId, data);
        },
        resize(cols, rows) {
          if (closed || exit || endpoint.resizePty !== true) return;
          return bridge.terminalResize!(ownAttachId, cols, rows);
        },
        close() {
          if (closed) return;
          closed = true;
          listeners.clear();
          exitListeners.clear();
          backlog.take();
          off();
          return bridge.terminalDetach!(ownAttachId);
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
