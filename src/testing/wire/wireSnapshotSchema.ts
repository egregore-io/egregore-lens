import wireSnapshotSchema from "./wireSnapshot.schema.json";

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
  gatewayUrl: string;
  identity: string;
  threads: WireThread[];
  members: WireMember[];
  histories: Record<string, WireHistoryEntry[]>;
  sessions: Record<string, WireSession>;
};

export type WireSnapshotFixtureSchema = {
  name: "WireSnapshotFixture";
  version: 1;
  requiredRootKeys: readonly (keyof WireSnapshot)[];
  requiredThreadKeys: readonly (keyof WireThread)[];
  requiredMemberKeys: readonly (keyof WireMember)[];
  requiredHistoryEntryKeys: readonly (keyof WireHistoryEntry)[];
  requiredSessionKeys: readonly (keyof WireSession)[];
  supportedReadVerbs: readonly string[];
  supportedWriteLikeVerbs: readonly string[];
};

export const WIRE_SNAPSHOT_SCHEMA =
  wireSnapshotSchema as WireSnapshotFixtureSchema;

export function validateWireSnapshot(
  value: unknown,
  source = "wire snapshot",
): WireSnapshot {
  const snapshot = record(value, source);
  for (const key of WIRE_SNAPSHOT_SCHEMA.requiredRootKeys) {
    requireOwn(snapshot, key, source);
  }

  requireNonEmptyString(snapshot, "gatewayUrl", source);
  requireNonEmptyString(snapshot, "identity", source);
  optionalNumber(snapshot, "capturedAt", source);

  const threads = array(snapshot.threads, `${source}.threads`);
  threads.forEach((threadValue, index) => {
    const thread = record(threadValue, `${source}.threads[${index}]`);
    for (const key of WIRE_SNAPSHOT_SCHEMA.requiredThreadKeys) {
      requireOwn(thread, key, `${source}.threads[${index}]`);
    }
    requireNonEmptyString(thread, "name", `${source}.threads[${index}]`);
    optionalStringArray(thread, "members", `${source}.threads[${index}]`);
    optionalNullableNumber(thread, "lastAt", `${source}.threads[${index}]`);
  });

  const members = array(snapshot.members, `${source}.members`);
  members.forEach((memberValue, index) => {
    const member = record(memberValue, `${source}.members[${index}]`);
    for (const key of WIRE_SNAPSHOT_SCHEMA.requiredMemberKeys) {
      requireOwn(member, key, `${source}.members[${index}]`);
    }
    requireNonEmptyString(member, "name", `${source}.members[${index}]`);
    requireNonEmptyString(member, "sessionId", `${source}.members[${index}]`);
  });

  const histories = record(snapshot.histories, `${source}.histories`);
  for (const [threadName, entriesValue] of Object.entries(histories)) {
    const entries = array(entriesValue, `${source}.histories.${threadName}`);
    entries.forEach((entryValue, index) => {
      const entry = record(
        entryValue,
        `${source}.histories.${threadName}[${index}]`,
      );
      for (const key of WIRE_SNAPSHOT_SCHEMA.requiredHistoryEntryKeys) {
        requireOwn(entry, key, `${source}.histories.${threadName}[${index}]`);
      }
      requireNonEmptyString(
        entry,
        "from",
        `${source}.histories.${threadName}[${index}]`,
      );
      requireNumber(entry, "when", `${source}.histories.${threadName}[${index}]`);
      requireString(entry, "body", `${source}.histories.${threadName}[${index}]`);
    });
  }

  const sessions = record(snapshot.sessions, `${source}.sessions`);
  for (const [name, sessionValue] of Object.entries(sessions)) {
    const session = record(sessionValue, `${source}.sessions.${name}`);
    if (session.runtimes !== undefined) {
      const runtimes = array(session.runtimes, `${source}.sessions.${name}.runtimes`);
      runtimes.forEach((runtimeValue, index) => {
        const runtime = record(
          runtimeValue,
          `${source}.sessions.${name}.runtimes[${index}]`,
        );
        optionalStringArray(
          runtime,
          "capabilities",
          `${source}.sessions.${name}.runtimes[${index}]`,
        );
      });
    }
    if (session.dm !== undefined) {
      const events = array(session.dm, `${source}.sessions.${name}.dm`);
      events.forEach((eventValue, index) => {
        const event = record(
          eventValue,
          `${source}.sessions.${name}.dm[${index}]`,
        );
        requireNumber(event, "when", `${source}.sessions.${name}.dm[${index}]`);
      });
    }
  }

  return value as WireSnapshot;
}

export function wireSnapshotIdentity(snapshot: WireSnapshot): string {
  const identity = snapshot.identity.trim();
  if (!identity) {
    throw new Error("[wire] invalid snapshot identity: expected non-empty string");
  }
  return identity;
}

export function cloneWireSnapshot(snapshot: WireSnapshot): WireSnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as WireSnapshot;
}

function record(value: unknown, path: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`[wire] invalid snapshot: ${path} must be an object`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, path: string): readonly unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`[wire] invalid snapshot: ${path} must be an array`);
  }
  return value;
}

function requireOwn(
  value: Record<string, unknown>,
  key: string,
  path: string,
): void {
  if (!Object.prototype.hasOwnProperty.call(value, key)) {
    throw new Error(`[wire] invalid snapshot: ${path}.${key} is required`);
  }
}

function requireString(
  value: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const next = value[key];
  if (typeof next !== "string") {
    throw new Error(`[wire] invalid snapshot: ${path}.${key} must be a string`);
  }
  return next;
}

function requireNonEmptyString(
  value: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const next = requireString(value, key, path).trim();
  if (!next) {
    throw new Error(
      `[wire] invalid snapshot: ${path}.${key} must be a non-empty string`,
    );
  }
  return next;
}

function requireNumber(
  value: Record<string, unknown>,
  key: string,
  path: string,
): number {
  const next = value[key];
  if (typeof next !== "number" || !Number.isFinite(next)) {
    throw new Error(`[wire] invalid snapshot: ${path}.${key} must be a number`);
  }
  return next;
}

function optionalNumber(
  value: Record<string, unknown>,
  key: string,
  path: string,
): void {
  if (value[key] !== undefined) requireNumber(value, key, path);
}

function optionalNullableNumber(
  value: Record<string, unknown>,
  key: string,
  path: string,
): void {
  if (value[key] !== undefined && value[key] !== null) {
    requireNumber(value, key, path);
  }
}

function optionalStringArray(
  value: Record<string, unknown>,
  key: string,
  path: string,
): void {
  const next = value[key];
  if (next === undefined) return;
  const items = array(next, `${path}.${key}`);
  for (const [index, item] of items.entries()) {
    if (typeof item !== "string") {
      throw new Error(
        `[wire] invalid snapshot: ${path}.${key}[${index}] must be a string`,
      );
    }
  }
}
