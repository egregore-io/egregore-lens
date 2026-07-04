import type {
  BackendInvokeArgs,
  PluginBackendInvoke,
} from "@lens/plugin";
import type { PluginFailureReporter } from "@/plugin/runtime/backendInvoke";
import { createAppTestRuntime } from "@/runtime/implementations/appTestRuntime";
import type { LensRuntimeContract } from "@/runtime/LensRuntimeContract";

export type WireThread = {
  name: string;
  members?: readonly string[];
  lastAt?: number | null;
};

export type WireMember = {
  agentId?: string | null;
  kind?: string | null;
  tier?: string | null;
  name: string;
  sessionId: string;
  agent?: string | null;
  role?: string | null;
  presence?: string | null;
  currentWork?: string | null;
};

export type WireHistoryEntry = {
  messageId?: string | null;
  from: string;
  when: number;
  summary?: string | null;
  body: string;
};

export type WireRuntime = {
  name?: string | null;
  runtimeId?: string | null;
  agentId?: string | null;
  harness?: string | null;
  transport?: string | null;
  presence?: string | null;
  cwd?: string | null;
  startedAt?: number | null;
  lastHeartbeat?: number | null;
  capabilities?: readonly string[];
};

export type WireObserveEvent = {
  role?: string | null;
  from?: string | null;
  when: number;
  text?: string | null;
  body?: string | null;
};

export type WireSession = {
  agent?: unknown;
  runtimes?: readonly WireRuntime[];
  dm?: readonly WireObserveEvent[];
};

export type WireSnapshot = {
  capturedAt?: number;
  gatewayUrl?: string | null;
  identity?: string | null;
  threads: WireThread[];
  members: WireMember[];
  histories: Record<string, WireHistoryEntry[]>;
  sessions: Record<string, WireSession>;
};

type WireSnapshotBackendInput = {
  namespace: string;
  backend: PluginBackendInvoke;
  fail: PluginFailureReporter;
  getSnapshot: () => WireSnapshot | null;
  wireMode: () => boolean;
};

let activeWireSnapshot: WireSnapshot | null = null;

export function createWireSnapshotRuntime(
  snapshot: WireSnapshot,
): LensRuntimeContract {
  installWireSnapshot(snapshot);
  return createAppTestRuntime();
}

export function installWireSnapshot(snapshot: WireSnapshot): WireSnapshot {
  activeWireSnapshot = cloneSnapshot(snapshot);
  if (typeof window !== "undefined") {
    (window as unknown as { __wireSnapshot?: WireSnapshot }).__wireSnapshot =
      activeWireSnapshot;
  }
  return activeWireSnapshot;
}

export function getWireSnapshot(): WireSnapshot | null {
  if (activeWireSnapshot) return activeWireSnapshot;
  if (typeof window === "undefined") return null;
  return (
    (window as unknown as { __wireSnapshot?: WireSnapshot }).__wireSnapshot ??
    null
  );
}

export function isWireMode(): boolean {
  if (!import.meta.env.DEV) return false;
  if (typeof window === "undefined") return false;
  return new URLSearchParams(window.location.search).get("wire") === "1";
}

export function seedWirePluginIdentity(snapshot: WireSnapshot): void {
  if (typeof window === "undefined") return;
  const name = wireIdentity(snapshot);
  window.localStorage.setItem(
    "lens.plugin:lens.nexus:identity",
    JSON.stringify({ name, registered: true }),
  );
}

export function wireIdentity(snapshot: WireSnapshot): string {
  const configured = snapshot.identity?.trim();
  if (configured) return configured;
  const human = snapshot.members.find(
    (member) => member.kind === "human" || member.agent === "human",
  );
  return human?.name ?? "operator";
}

export function wrapInvokeForWireSnapshot(
  namespace: string,
  backend: PluginBackendInvoke,
  fail: PluginFailureReporter,
): PluginBackendInvoke {
  if (!import.meta.env.DEV) return backend;
  return createWireSnapshotBackend({
    namespace,
    backend,
    fail,
    getSnapshot: getWireSnapshot,
    wireMode: isWireMode,
  });
}

export function createWireSnapshotBackend({
  namespace,
  backend,
  fail,
  getSnapshot,
  wireMode,
}: WireSnapshotBackendInput): PluginBackendInvoke {
  return {
    async invoke<T = unknown>(
      verb: string,
      args: BackendInvokeArgs = {},
    ): Promise<T> {
      if (!wireMode()) return backend.invoke<T>(verb, args);

      const snapshot = getSnapshot();
      if (!snapshot) {
        const error = new Error("[wire] snapshot is not installed");
        fail(`backend.${verb}`, error);
        throw error;
      }

      try {
        return resolveWireSnapshotInvoke(namespace, snapshot, verb, args) as T;
      } catch (error) {
        fail(`backend.${verb}`, error);
        throw error;
      }
    },
  };
}

export function resolveWireSnapshotInvoke(
  namespace: string,
  snapshot: WireSnapshot,
  verb: string,
  args: BackendInvokeArgs = {},
): unknown {
  if (namespace !== "nexus") {
    throw new Error(`[wire] unsupported plugin namespace "${namespace}"`);
  }

  switch (verb) {
    case "status":
      return {
        configured: true,
        connected: true,
        gatewayUrl: snapshot.gatewayUrl ?? null,
        identity: wireIdentity(snapshot),
      };
    case "threads":
      return { threads: snapshot.threads };
    case "members":
      return { members: snapshot.members.map(normalizeMember) };
    case "thread_history":
      return threadHistory(snapshot, stringArg(args, "name"), numberArg(args, "limit"));
    case "runtimes":
      return { runtimes: runtimes(snapshot) };
    case "observe_tail":
      return observeTail(snapshot, stringArg(args, "name") || stringArg(args, "target"));
    case "create_thread":
      return createThread(snapshot, stringArg(args, "name"), stringArrayArg(args, "members"));
    case "post":
      return postThread(snapshot, stringArg(args, "thread"), stringArg(args, "message"));
    case "prompt":
      return promptSession(snapshot, stringArg(args, "name"), stringArg(args, "message"));
    case "login":
    case "first_boot":
      return { ok: true, name: stringArg(args, "name") || wireIdentity(snapshot) };
    case "search":
      return searchSnapshot(snapshot, stringArg(args, "query"), numberArg(args, "limit"));
    default:
      throw new Error(`[wire] unsupported plugin backend verb nexus.${verb}`);
  }
}

function normalizeMember(member: WireMember): Required<WireMember> {
  const kind = member.kind ?? null;
  const agent = member.agent ?? (kind === "human" ? "human" : "other");
  return {
    agentId: member.agentId ?? `a_${member.sessionId}`,
    kind,
    tier: member.tier ?? null,
    name: member.name,
    sessionId: member.sessionId,
    agent,
    role: member.role ?? null,
    presence: member.presence ?? "offline",
    currentWork: member.currentWork ?? null,
  };
}

function threadHistory(
  snapshot: WireSnapshot,
  name: string,
  limit: number | null,
): { entries: WireHistoryEntry[] } {
  const entries = snapshot.histories[name] ?? [];
  return {
    entries: limit === null ? entries : entries.slice(-limit),
  };
}

function runtimes(snapshot: WireSnapshot) {
  return Object.entries(snapshot.sessions).flatMap(([name, session]) =>
    (session.runtimes ?? []).map((runtime) => ({
      name: runtime.name ?? name,
      transport: runtime.transport ?? "snapshot",
      presence: runtime.presence ?? "offline",
      harness: runtime.harness ?? "other",
      cwd: runtime.cwd ?? null,
      startedAt: runtime.startedAt ?? null,
      lastHeartbeat: runtime.lastHeartbeat ?? null,
      capabilities: runtime.capabilities,
    })),
  );
}

function observeTail(snapshot: WireSnapshot, target: string) {
  const session = snapshot.sessions[target];
  const events = (session?.dm ?? []).map((event) => ({
    role: event.role ?? (event.from === wireIdentity(snapshot) ? "operator" : "agent"),
    from: event.from ?? null,
    when: event.when,
    text: event.text ?? event.body ?? "",
  }));
  return { events, live: false };
}

function createThread(
  snapshot: WireSnapshot,
  name: string,
  members: readonly string[],
) {
  if (!name) throw new Error("[wire] create_thread requires name");
  if (!snapshot.threads.some((thread) => thread.name === name)) {
    snapshot.threads.push({ name, members, lastAt: null });
  }
  snapshot.histories[name] ??= [];
  return { ok: true };
}

function postThread(snapshot: WireSnapshot, threadName: string, message: string) {
  if (!threadName) throw new Error("[wire] post requires thread");
  const when = Date.now();
  snapshot.histories[threadName] ??= [];
  snapshot.histories[threadName]!.push({
    messageId: `wire-${when}`,
    from: wireIdentity(snapshot),
    when,
    summary: null,
    body: message,
  });
  const thread = snapshot.threads.find((candidate) => candidate.name === threadName);
  if (thread) thread.lastAt = when;
  else snapshot.threads.push({ name: threadName, members: [], lastAt: when });
  return { ok: true };
}

function promptSession(snapshot: WireSnapshot, name: string, message: string) {
  if (!name) throw new Error("[wire] prompt requires name");
  const when = Date.now();
  const existing = snapshot.sessions[name] ?? { runtimes: [], dm: [] };
  const nextDm = [...(existing.dm ?? [])];
  nextDm.push({
    role: "operator",
    from: wireIdentity(snapshot),
    when,
    text: message,
  });
  snapshot.sessions[name] = { ...existing, dm: nextDm };
  return { ok: true };
}

function searchSnapshot(
  snapshot: WireSnapshot,
  query: string,
  limit: number | null,
) {
  const needle = query.trim().toLocaleLowerCase();
  const hits = Object.entries(snapshot.histories).flatMap(([thread, entries]) =>
    entries
      .filter((entry) => !needle || entry.body.toLocaleLowerCase().includes(needle))
      .map((entry) => ({ thread, ...entry })),
  );
  return { hits: limit === null ? hits : hits.slice(0, limit) };
}

function stringArg(args: BackendInvokeArgs, key: string): string {
  const value = args[key];
  return typeof value === "string" ? value : "";
}

function numberArg(args: BackendInvokeArgs, key: string): number | null {
  const value = args[key];
  return typeof value === "number" ? value : null;
}

function stringArrayArg(args: BackendInvokeArgs, key: string): readonly string[] {
  const value = args[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function cloneSnapshot(snapshot: WireSnapshot): WireSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as WireSnapshot;
}
