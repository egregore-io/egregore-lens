/**
 * Structured Lens chat-stream diagnostics routed into Lens's own
 * LogsService (`lens_nexus_chat` source / `lens.nexus.chat` component) so
 * lane freeze/recovery, behind-server catch-up, and cursor-reset events appear
 * directly in the Lens Logs panel, filterable by agent and session.
 */

export interface ChatStreamLogEntry {
  event: string;
  summary: string;
  level?: "debug" | "info" | "warn" | "error";
  outcome?: "ok" | "fail" | "held" | "retry" | "timeout" | "skip";
  agent?: string;
  sessionId?: string;
  data?: Record<string, unknown>;
}

export interface NexusPluginLogEntry extends ChatStreamLogEntry {
  component: string;
}

const pendingChatStreamLogs: Array<Record<string, unknown>> = [];
let chatStreamFlushTimer: ReturnType<typeof setTimeout> | null = null;
let rendererLogMode: "errors" | "everything" | "unset" = "unset";

export function setRendererLogMode(mode: "errors" | "everything" | "unset"): void {
  rendererLogMode = mode;
}

export function getRendererLogMode(): "errors" | "everything" | "unset" {
  return rendererLogMode;
}

let logModeSyncInstalled = false;
export function installRendererLogModeSync(): void {
  if (logModeSyncInstalled) return;
  const bridge = (
    globalThis as {
      lensElectron?: {
        getLogMode?: () => Promise<{ mode?: string } | null>;
        onLogModeChanged?: (cb: (snap: { mode?: string }) => void) => () => void;
      };
    }
  ).lensElectron;
  if (!bridge) return;
  logModeSyncInstalled = true;
  const apply = (snap: { mode?: string } | null | undefined) => {
    if (snap?.mode === "errors" || snap?.mode === "everything") {
      setRendererLogMode(snap.mode);
    }
  };
  if (typeof bridge.getLogMode === "function") {
    void bridge.getLogMode().then(apply).catch(() => {});
  }
  if (typeof bridge.onLogModeChanged === "function") {
    bridge.onLogModeChanged(apply);
  }
}

installRendererLogModeSync();

function flushChatStreamLogs(): void {
  chatStreamFlushTimer = null;
  if (pendingChatStreamLogs.length === 0) return;
  const batch = pendingChatStreamLogs.splice(0, 50);
  try {
    const bridge = (
      globalThis as {
        lensElectron?: {
          invoke?: (cmd: string, args: unknown) => Promise<unknown>;
        };
      }
    ).lensElectron;
    if (bridge && typeof bridge.invoke === "function") {
      void bridge
        .invoke("logs.append_nexus_events", { entries: batch })
        .catch(() => {});
    }
  } catch {
    // Diagnostics must never disrupt chat rendering or hydration.
  }
  if (pendingChatStreamLogs.length > 0 && !chatStreamFlushTimer) {
    chatStreamFlushTimer = setTimeout(flushChatStreamLogs, 250);
  }
}

export function emitNexusPluginLog(entry: NexusPluginLogEntry): void {
  const level = entry.level ?? "info";
  if (rendererLogMode === "errors" && level !== "error") {
    return;
  }
  try {
    pendingChatStreamLogs.push({
      event: entry.event,
      level,
      component: entry.component,
      summary: entry.summary,
      ...(entry.outcome ? { outcome: entry.outcome } : {}),
      ...(entry.agent ? { agent: entry.agent } : {}),
      ...(entry.sessionId ? { session_id: entry.sessionId } : {}),
      ...(entry.data ? { data: entry.data } : {}),
    });
    if (pendingChatStreamLogs.length > 200) {
      pendingChatStreamLogs.splice(0, pendingChatStreamLogs.length - 200);
    }
    if (!chatStreamFlushTimer) {
      chatStreamFlushTimer = setTimeout(flushChatStreamLogs, 250);
    }
  } catch {
    // Never disrupt UI state transitions.
  }
}

export function emitChatStreamLog(entry: ChatStreamLogEntry): void {
  emitNexusPluginLog({ ...entry, component: "lens.nexus.chat" });
}

/** Flush queued chat-stream logs immediately (used in unit tests). */
export function flushChatStreamLogsNow(): void {
  if (chatStreamFlushTimer) {
    clearTimeout(chatStreamFlushTimer);
    chatStreamFlushTimer = null;
  }
  flushChatStreamLogs();
}
