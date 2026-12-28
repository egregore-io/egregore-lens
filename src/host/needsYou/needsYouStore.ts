import { randomUUID } from "node:crypto";
import {
  giveWay,
  LensStoreError,
  WRITE_TRIES,
  type LensRow,
  type LensStoreTransport,
  type LensWriteOp,
} from "../../threads/storage/transport";
import { type Subscribe } from "../pluginEvents";
import { pluginStore, type PluginCall } from "../pluginStore";
import {
  NEEDS_YOU_SCHEMA_MUTATION_ID,
  NEEDS_YOU_SCHEMA_SUBJECT,
  NEEDS_YOU_SUBJECT,
  needsYouTables,
} from "./needsYouTables";
import { coreTakeoverTables } from "../coreTakeover";

export type NeedsYouType = "decision" | "conversation" | "action";
export type NeedsYouStatus = "open" | "resolved" | "dismissed";
export type NeedsYouActionKind = "" | "command" | "sign_in" | "general";

export interface NeedsYouItem {
  id: string;
  type: NeedsYouType;
  status: NeedsYouStatus;
  project_id: string | null;
  agent_id: string;
  agent_name: string;
  reason: string;
  detail: string;
  link: string;
  dedupe_key: string;
  version_key: string;
  action_kind: NeedsYouActionKind;
  command: string | null;
  cwd: string | null;
  sign_in_url: string | null;
  session_id: string | null;
  message_id: string | null;
  gateway_url: string | null;
  ask_user_json: string | null;
  metadata_json: string;
  revision: number;
  request_count: number;
  created_at: number;
  updated_at: number;
  last_notified_at: number | null;
  resolved_at: number | null;
  resolved_by: string | null;
  resolution_reason: string;
}

export interface NeedsYouRequestInput {
  id?: string;
  type: NeedsYouType;
  project_id?: string | null;
  agent_id: string;
  agent_name?: string;
  reason: string;
  detail?: string;
  link?: string;
  dedupe_key?: string;
  version_key?: string;
  action_kind?: NeedsYouActionKind;
  command?: string | null;
  cwd?: string | null;
  sign_in_url?: string | null;
  session_id?: string | null;
  message_id?: string | null;
  gateway_url?: string | null;
  ask_user_json?: string | null;
  metadata_json?: string;
}

export interface NeedsYouListFilter {
  status?: NeedsYouStatus | "all";
  project_id?: string | null;
  agent_id?: string | null;
  session_id?: string | null;
  type?: NeedsYouType | null;
}

export interface NeedsYouChangeEvent {
  type: "needs_you.created" | "needs_you.updated" | "needs_you.resolved";
  item: NeedsYouItem;
}

export interface NeedsYouService {
  list(filter?: NeedsYouListFilter): Promise<{ items: NeedsYouItem[]; counts: { open: number; total: number } }>;
  request(input: NeedsYouRequestInput): Promise<{ item: NeedsYouItem; deduplicated: boolean }>;
  resolve(input: {
    id: string;
    status?: "resolved" | "dismissed";
    resolved_by?: string | null;
    resolution_reason?: string;
  }): Promise<{ item: NeedsYouItem | null; changed: boolean }>;
  /**
   * A message of the person that an agent has got. The answers to a question set close that
   * question; any other message only leaves its time on the questions the agent has open.
   */
  noteMessage(input: {
    session_id?: string | null;
    agent_id?: string | null;
    answered_set_id?: string | null;
  }): Promise<{ closed: NeedsYouItem[]; asked_again: NeedsYouItem[] }>;
  subscribe(listener: (event: NeedsYouChangeEvent) => void): () => void;
}

const VALID_TYPES = new Set<NeedsYouType>(["decision", "conversation", "action"]);
const VALID_ACTION_KINDS = new Set<NeedsYouActionKind>(["", "command", "sign_in", "general"]);

function jsonObject(text: string | null): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function nowSeconds(): number {
  return Date.now() / 1000;
}

function rowToItem(row: LensRow): NeedsYouItem {
  return {
    id: String(row.id ?? ""),
    type: (VALID_TYPES.has(row.type as NeedsYouType) ? row.type : "conversation") as NeedsYouType,
    status: (row.status === "resolved" || row.status === "dismissed" ? row.status : "open") as NeedsYouStatus,
    project_id: typeof row.project_id === "string" ? row.project_id : null,
    agent_id: String(row.agent_id ?? ""),
    agent_name: String(row.agent_name ?? ""),
    reason: String(row.reason ?? ""),
    detail: String(row.detail ?? ""),
    link: String(row.link ?? ""),
    dedupe_key: String(row.dedupe_key ?? ""),
    version_key: String(row.version_key ?? ""),
    action_kind: (VALID_ACTION_KINDS.has(row.action_kind as NeedsYouActionKind) ? row.action_kind : "") as NeedsYouActionKind,
    command: typeof row.command === "string" ? row.command : null,
    cwd: typeof row.cwd === "string" ? row.cwd : null,
    sign_in_url: typeof row.sign_in_url === "string" ? row.sign_in_url : null,
    session_id: typeof row.session_id === "string" ? row.session_id : null,
    message_id: typeof row.message_id === "string" ? row.message_id : null,
    gateway_url: typeof row.gateway_url === "string" ? row.gateway_url : null,
    ask_user_json: typeof row.ask_user_json === "string" ? row.ask_user_json : null,
    metadata_json: typeof row.metadata_json === "string" ? row.metadata_json : "{}",
    revision: Number(row.revision ?? 1),
    request_count: Number(row.request_count ?? 1),
    created_at: Number(row.created_at ?? 0),
    updated_at: Number(row.updated_at ?? 0),
    last_notified_at: typeof row.last_notified_at === "number" ? row.last_notified_at : null,
    resolved_at: typeof row.resolved_at === "number" ? row.resolved_at : null,
    resolved_by: typeof row.resolved_by === "string" ? row.resolved_by : null,
    resolution_reason: String(row.resolution_reason ?? ""),
  };
}

export async function openNeedsYouStore(
  call: PluginCall,
  signal = new AbortController().signal,
  subscribe?: Subscribe,
): Promise<LensStoreTransport> {
  return pluginStore(call, signal, subscribe, {
    subject: NEEDS_YOU_SCHEMA_SUBJECT,
    mutationId: NEEDS_YOU_SCHEMA_MUTATION_ID,
    tables: [...needsYouTables, ...coreTakeoverTables],
    checkDiscussionRules: false,
  });
}

export interface NeedsYouPushPayload {
  event: "needs_you.created";
  id: string;
  type: NeedsYouType;
  agent_id: string;
  agent_name: string;
  reason: string;
  detail: string;
  link: string;
  project_id: string | null;
  revision: number;
}

/**
 * Forwards core Needs-you creation events to the existing Web Push sender.
 * Sends strictly once per (id, revision) for open created items; resolved or
 * dismissed items never trigger a phone push.
 */
export function wireNeedsYouPushForwarder(
  service: NeedsYouService,
  sendPush: (payload: NeedsYouPushPayload) => Promise<unknown> | void,
): () => void {
  const sentKeys = new Set<string>();
  return service.subscribe((ev) => {
    if (ev.type !== "needs_you.created") return;
    if (ev.item.status !== "open") return;
    const key = `${ev.item.id}:r${ev.item.revision}`;
    if (sentKeys.has(key)) return;
    sentKeys.add(key);
    void Promise.resolve(
      sendPush({
        event: "needs_you.created",
        id: ev.item.id,
        type: ev.item.type,
        agent_id: ev.item.agent_id,
        agent_name: ev.item.agent_name,
        reason: ev.item.reason,
        detail: ev.item.detail,
        link: ev.item.link,
        project_id: ev.item.project_id,
        revision: ev.item.revision,
      }),
    ).catch(() => {
      // push delivery failures must never break core Needs you writes
    });
  });
}

export function createNeedsYouService(store: LensStoreTransport): NeedsYouService {
  const listeners = new Set<(event: NeedsYouChangeEvent) => void>();

  function emit(event: NeedsYouChangeEvent): void {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  async function readAll(): Promise<{ items: NeedsYouItem[]; revision: number }> {
    const items: NeedsYouItem[] = [];
    let offset = 0;
    let revision = 0;
    for (;;) {
      const page = await store.read({
        subject: NEEDS_YOU_SUBJECT,
        table: "needs_you_items",
        orderBy: [
          { col: "created_at", dir: "asc" },
          { col: "id", dir: "asc" },
        ],
        limit: 500,
        offset,
      });
      revision = page.revision;
      for (const row of page.rows) {
        items.push(rowToItem(row));
      }
      if (!page.truncated || page.rows.length === 0) break;
      offset += page.rows.length;
    }
    return { items, revision };
  }

  async function runGuardedWrite<T>(
    label: string,
    build: (current: NeedsYouItem[]) => { operations: LensWriteOp[]; result: T; events?: NeedsYouChangeEvent[] },
  ): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt < WRITE_TRIES; attempt++) {
      const { items, revision } = await readAll();
      const { operations, result, events } = build(items);
      if (operations.length === 0) return result;
      try {
        await store.batch({
          subject: NEEDS_YOU_SUBJECT,
          expectedRevision: revision,
          mutationId: `${label}:${randomUUID()}`,
          operations,
        });
        if (events) {
          for (const ev of events) emit(ev);
        }
        return result;
      } catch (err) {
        if (err instanceof LensStoreError && (err.kind === "stale_revision" || err.kind === "stale_position" || err.kind === "conflict")) {
          lastError = err;
          await giveWay(attempt);
          continue;
        }
        throw err;
      }
    }
    throw lastError instanceof Error ? lastError : new LensStoreError("conflict", "Could not commit Needs you update");
  }

  return {
    async list(filter = {}) {
      const { items } = await readAll();
      const openCount = items.filter((i) => i.status === "open").length;
      const statusFilter = filter.status ?? "open";
      const filtered = items.filter((item) => {
        if (statusFilter !== "all" && item.status !== statusFilter) return false;
        if (filter.project_id && item.project_id !== filter.project_id) return false;
        if (filter.agent_id && item.agent_id !== filter.agent_id) return false;
        if (filter.session_id && item.session_id !== filter.session_id) return false;
        if (filter.type && item.type !== filter.type) return false;
        return true;
      });
      return { items: filtered, counts: { open: openCount, total: items.length } };
    },

    async request(input) {
      if (!VALID_TYPES.has(input.type)) {
        throw new Error(`Invalid needs_you type: ${input.type}`);
      }
      if (!input.agent_id?.trim()) throw new Error("agent_id is required");
      if (!input.reason?.trim()) throw new Error("reason is required");

      const dedupeKey = (input.dedupe_key?.trim() || `${input.type}:${input.agent_id}:${input.session_id ?? ""}:${input.reason.trim()}`);
      const ts = nowSeconds();

      return runGuardedWrite<{ item: NeedsYouItem; deduplicated: boolean }>("needs_you_request", (current) => {
        const existing = current.find((i) => i.status === "open" && i.dedupe_key === dedupeKey);
        if (existing) {
          const updated: NeedsYouItem = {
            ...existing,
            reason: input.reason.trim(),
            detail: input.detail ?? existing.detail,
            link: input.link ?? existing.link,
            ask_user_json: input.ask_user_json !== undefined ? input.ask_user_json : existing.ask_user_json,
            revision: existing.revision + 1,
            request_count: existing.request_count + 1,
            updated_at: ts,
          };
          return {
            operations: [
              {
                table: "needs_you_items",
                op: "update",
                set: {
                  reason: updated.reason,
                  detail: updated.detail,
                  link: updated.link,
                  ask_user_json: updated.ask_user_json,
                  revision: updated.revision,
                  request_count: updated.request_count,
                  updated_at: updated.updated_at,
                },
                filter: [{ col: "id", op: "eq", value: existing.id }],
                expectChanges: { min: 1, max: 1 },
              },
            ],
            result: { item: updated, deduplicated: true },
            events: [{ type: "needs_you.updated", item: updated }],
          };
        }

        const item: NeedsYouItem = {
          id: input.id?.trim() || `ny_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          type: input.type,
          status: "open",
          project_id: input.project_id ?? null,
          agent_id: input.agent_id.trim(),
          agent_name: input.agent_name ?? "",
          reason: input.reason.trim(),
          detail: input.detail ?? "",
          link: input.link ?? "",
          dedupe_key: dedupeKey,
          version_key: input.version_key ?? "",
          action_kind: input.action_kind ?? "",
          command: input.command ?? null,
          cwd: input.cwd ?? null,
          sign_in_url: input.sign_in_url ?? null,
          session_id: input.session_id ?? null,
          message_id: input.message_id ?? null,
          gateway_url: input.gateway_url ?? null,
          ask_user_json: input.ask_user_json ?? null,
          metadata_json: input.metadata_json ?? "{}",
          revision: 1,
          request_count: 1,
          created_at: ts,
          updated_at: ts,
          last_notified_at: null,
          resolved_at: null,
          resolved_by: null,
          resolution_reason: "",
        };
        return {
          operations: [
            {
              table: "needs_you_items",
              op: "insert",
              row: { ...item },
            },
          ],
          result: { item, deduplicated: false },
          events: [{ type: "needs_you.created", item }],
        };
      });
    },

    async resolve(input) {
      const targetStatus: NeedsYouStatus = input.status === "dismissed" ? "dismissed" : "resolved";
      const ts = nowSeconds();
      return runGuardedWrite<{ item: NeedsYouItem | null; changed: boolean }>("needs_you_resolve", (current) => {
        const existing = current.find((i) => i.id === input.id);
        if (!existing) return { operations: [], result: { item: null, changed: false } };
        if (existing.status !== "open") return { operations: [], result: { item: existing, changed: false } };
        const updated: NeedsYouItem = {
          ...existing,
          status: targetStatus,
          revision: existing.revision + 1,
          updated_at: ts,
          resolved_at: ts,
          resolved_by: input.resolved_by ?? null,
          resolution_reason: input.resolution_reason ?? "",
        };
        return {
          operations: [
            {
              table: "needs_you_items",
              op: "update",
              set: {
                status: updated.status,
                revision: updated.revision,
                updated_at: updated.updated_at,
                resolved_at: updated.resolved_at,
                resolved_by: updated.resolved_by,
                resolution_reason: updated.resolution_reason,
              },
              filter: [{ col: "id", op: "eq", value: existing.id }],
              expectChanges: { min: 1, max: 1 },
            },
          ],
          result: { item: updated, changed: true },
          events: [{ type: "needs_you.resolved", item: updated }],
        };
      });
    },

    async noteMessage(input) {
      const ts = nowSeconds();
      return runGuardedWrite("needs_you_note_message", (current) => {
        const matching = current.filter(
          (i) =>
            i.status === "open" &&
            i.type !== "action" &&
            (input.session_id ? i.session_id === input.session_id : !!input.agent_id && i.agent_id === input.agent_id) &&
            (!input.answered_set_id || jsonObject(i.ask_user_json).set_id === input.answered_set_id),
        );
        const changed = matching.map((item): NeedsYouItem => ({
          ...item,
          revision: item.revision + 1,
          updated_at: ts,
          ...(input.answered_set_id
            ? { status: "resolved", resolved_at: ts, resolved_by: "user", resolution_reason: "answered" }
            : { metadata_json: JSON.stringify({ ...jsonObject(item.metadata_json), personWroteAt: Math.round(ts * 1000) }) }),
        }));
        const operations = changed.map((item): LensWriteOp => ({
          table: "needs_you_items",
          op: "update",
          set: {
            status: item.status,
            revision: item.revision,
            updated_at: item.updated_at,
            resolved_at: item.resolved_at,
            resolved_by: item.resolved_by,
            resolution_reason: item.resolution_reason,
            metadata_json: item.metadata_json,
          },
          filter: [{ col: "id", op: "eq", value: item.id }],
          expectChanges: { min: 1, max: 1 },
        }));
        return {
          operations,
          result: input.answered_set_id
            ? { closed: changed, asked_again: [] }
            : { closed: [], asked_again: changed.filter((_, at) => !("personWroteAt" in jsonObject(matching[at]!.metadata_json))) },
          events: changed.map((item) => ({ type: input.answered_set_id ? "needs_you.resolved" : "needs_you.updated", item })),
        };
      });
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
