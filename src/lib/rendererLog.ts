import { loggingEnabled } from "./devLogging";
import { devLogStreamBuildEnabled, type DevLogEnv } from "./devLogFlags";
import { hasBackendBridge, invokeBackend } from "../runtime/transports/nativeBackend";

type ConsoleMethod = "debug" | "error" | "info" | "log" | "warn";

export interface RendererLogEntry {
  t: number;
  at: string;
  level: string;
  component: string;
  message: string;
  details?: Record<string, unknown>;
  session_id?: string;
  agent_id?: string;
  task_id?: string;
  branch_id?: string;
}

const ACTIVE_SESSION_STORAGE_KEY = "egregore-lens.active-session-id";
const RING_LIMIT = 500;
const PERSIST_BATCH_LIMIT = 50;
const PERSIST_FLUSH_MS = 500;
const SKIP_PREFIXES = ["[lens:data]", "[lens:ix]", "[lens-workspace]"];
const ring: RendererLogEntry[] = [];
let installed = false;
let persistQueue: RendererLogEntry[] = [];
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistInFlight = false;
let persistDisabledAfterFailures = false;

export function rendererLoggingBuildEnabled(
  env: DevLogEnv = import.meta.env,
): boolean {
  return devLogStreamBuildEnabled("renderer", env);
}

export function recentRendererEvents(n = 100): RendererLogEntry[] {
  return ring.slice(-n);
}

export function shouldCaptureConsoleMessage(
  message: string,
  method: ConsoleMethod,
): boolean {
  void method;
  const trimmed = message.trim();
  return !SKIP_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

export function logRendererEvent(
  level: string,
  component: string,
  message: string,
  options?: {
    details?: Record<string, unknown>;
    session_id?: string;
    agent_id?: string;
    task_id?: string;
    branch_id?: string;
  },
): void {
  if (!rendererLoggingBuildEnabled() || !loggingEnabled()) return;
  const t = Date.now();
  const details = options?.details;
  const session_id =
    options?.session_id ??
    stringDetail(details, "session_id") ??
    stringDetail(details, "sessionId") ??
    activeSessionId();
  const entry: RendererLogEntry = {
    t,
    at: clockLabel(t),
    level: normalizeLevel(level),
    component,
    message: message.slice(0, 8000),
    ...(details ? { details: sanitizeDetails(details) } : {}),
    session_id,
    agent_id: options?.agent_id ?? stringDetail(details, "agent_id") ?? stringDetail(details, "agentId"),
    task_id: options?.task_id ?? stringDetail(details, "task_id") ?? stringDetail(details, "taskId"),
    branch_id:
      options?.branch_id ??
      stringDetail(details, "branch_id") ??
      stringDetail(details, "branchId"),
  };
  ring.push(entry);
  if (ring.length > RING_LIMIT) ring.shift();
  schedulePersist(entry);
}

export function installRendererLogging(): void {
  if (!rendererLoggingBuildEnabled()) return;
  if (installed || typeof window === "undefined") return;
  installed = true;
  const methods: ConsoleMethod[] = ["debug", "error", "info", "log", "warn"];
  for (const method of methods) {
    const original = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      original(...args);
      const message = formatConsoleArgs(args);
      if (!shouldCaptureConsoleMessage(message, method)) return;
      logRendererEvent(consoleLevel(method), `lens.console.${method}`, message, {
        details: { method },
      });
    };
  }
}

function schedulePersist(entry: RendererLogEntry): void {
  if (!rendererLoggingBuildEnabled() || !hasBackendBridge() || persistDisabledAfterFailures) {
    return;
  }
  persistQueue.push(entry);
  if (persistQueue.length >= PERSIST_BATCH_LIMIT) {
    flushPersistQueue();
    return;
  }
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersistQueue();
  }, PERSIST_FLUSH_MS);
}

function flushPersistQueue(): void {
  if (persistInFlight || persistQueue.length === 0 || persistDisabledAfterFailures) return;
  const batch = persistQueue.splice(0, PERSIST_BATCH_LIMIT);
  persistInFlight = true;
  void invokeBackend<{ appended: number; path: string }>("logs.append_renderer_events", {
    entries: batch,
  })
    .catch(() => {
      persistDisabledAfterFailures = true;
    })
    .finally(() => {
      persistInFlight = false;
      if (persistQueue.length > 0 && !persistDisabledAfterFailures) {
        flushPersistQueue();
      }
    });
}

function clockLabel(t: number): string {
  return new Date(t).toISOString().slice(11, 23);
}

function consoleLevel(method: ConsoleMethod): string {
  if (method === "error") return "ERROR";
  if (method === "warn") return "WARN";
  if (method === "info") return "INFO";
  if (method === "debug") return "DEBUG";
  return "LOG";
}

function normalizeLevel(level: string): string {
  const normalized = level.toUpperCase();
  return normalized === "WARNING" ? "WARN" : normalized;
}

function formatConsoleArgs(args: unknown[]): string {
  return args.map(formatConsoleArg).join(" ").slice(0, 8000);
}

function formatConsoleArg(arg: unknown): string {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  if (typeof arg === "string") return arg;
  return safeJson(arg);
}

function sanitizeDetails(details: Record<string, unknown>): Record<string, unknown> {
  const json = safeJson(details);
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return { value: String(details) };
  }
}

function stringDetail(
  details: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = details?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function activeSessionId(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const value = window.localStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
    return value && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
