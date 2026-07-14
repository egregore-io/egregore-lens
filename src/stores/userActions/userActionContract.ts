export const USER_ACTION_EVENT = "lens:user-action";
export const USER_ACTION_SCHEMA = "lens.user_action.v1";

export type UserActionPhase =
  | "intent"
  | "started"
  | "succeeded"
  | "failed"
  | "cancelled";

export type UserActionTarget = Readonly<{
  kind: string;
  id: string;
}>;

export type UserActionFact = Readonly<{
  schema: typeof USER_ACTION_SCHEMA;
  action_id: string;
  area: string;
  action: string;
  phase: UserActionPhase;
  occurred_at: string;
  session_id?: string;
  surface_id?: string;
  target?: UserActionTarget;
  details?: Readonly<Record<string, unknown>>;
}>;

export type EmitUserActionInput = Readonly<{
  actionId?: string;
  area: string;
  action: string;
  phase: UserActionPhase;
  sessionId?: string | null;
  surfaceId?: string | null;
  target?: UserActionTarget;
  details?: Record<string, unknown>;
}>;

const actionBus = new EventTarget();

export function createUserActionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `ua_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function emitUserAction(input: EmitUserActionInput): UserActionFact {
  const fact = deepFreeze({
    schema: USER_ACTION_SCHEMA,
    action_id: boundedIdentifier(input.actionId ?? createUserActionId(), 160),
    area: boundedIdentifier(input.area, 80),
    action: boundedIdentifier(input.action, 120),
    phase: input.phase,
    occurred_at: new Date().toISOString(),
    ...(input.sessionId
      ? { session_id: boundedIdentifier(input.sessionId, 512) }
      : {}),
    ...(input.surfaceId
      ? { surface_id: boundedIdentifier(input.surfaceId, 512) }
      : {}),
    ...(input.target
      ? {
          target: {
            kind: boundedIdentifier(input.target.kind, 80),
            id: boundedIdentifier(input.target.id, 2_048),
          },
        }
      : {}),
    ...(input.details ? { details: boundedDetails(input.details) } : {}),
  }) satisfies UserActionFact;
  actionBus.dispatchEvent(
    new CustomEvent<UserActionFact>(USER_ACTION_EVENT, { detail: fact }),
  );
  return fact;
}

export function subscribeUserActions(
  listener: (fact: UserActionFact) => void,
): () => void {
  const receive = (event: Event) => {
    const fact = (event as CustomEvent<unknown>).detail;
    if (isUserActionFact(fact)) listener(fact);
  };
  actionBus.addEventListener(USER_ACTION_EVENT, receive);
  return () => actionBus.removeEventListener(USER_ACTION_EVENT, receive);
}

const MAX_FACT_BYTES = 8 * 1024;
const MAX_DETAILS_BYTES = 2 * 1024;
const ALLOWED_DETAIL_KEYS = new Set([
  "capability",
  "count",
  "error_code",
  "index",
  "mode",
  "operation",
  "origin",
  "reason",
  "source",
  "state",
  "status",
  "trigger",
]);

function boundedDetails(
  details: Record<string, unknown>,
): Readonly<Record<string, unknown>> {
  const allowed = Object.fromEntries(
    Object.entries(details)
      .filter(([key]) => ALLOWED_DETAIL_KEYS.has(key))
      .map(([key, value]) => [key, boundedDetailValue(value)]),
  );
  try {
    const serialized = JSON.stringify(allowed);
    if (new TextEncoder().encode(serialized).byteLength <= MAX_DETAILS_BYTES) {
      return deepFreeze(JSON.parse(serialized) as Record<string, unknown>);
    }
    return deepFreeze({
      truncated: true,
      keys: Object.keys(allowed).slice(0, 24),
    });
  } catch {
    return deepFreeze({ truncated: true });
  }
}

function boundedDetailValue(value: unknown): string | number | boolean | null {
  if (value == null) return null;
  if (typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  return String(value).slice(0, 256);
}

function boundedIdentifier(value: string, maxLength: number): string {
  return String(value).slice(0, maxLength);
}

function isUserActionFact(value: unknown): value is UserActionFact {
  if (!value || typeof value !== "object") return false;
  const fact = value as Partial<UserActionFact>;
  if (
    fact.schema !== USER_ACTION_SCHEMA ||
    typeof fact.action_id !== "string" ||
    typeof fact.area !== "string" ||
    typeof fact.action !== "string" ||
    typeof fact.occurred_at !== "string" ||
    !["intent", "started", "succeeded", "failed", "cancelled"].includes(
      String(fact.phase),
    )
  ) {
    return false;
  }
  try {
    return new TextEncoder().encode(JSON.stringify(fact)).byteLength <= MAX_FACT_BYTES;
  } catch {
    return false;
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}
