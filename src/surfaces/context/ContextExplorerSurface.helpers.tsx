import type { OverseerEvent } from "@/lib/ipc";
import type { ContextSnapshot } from "@/lib/types";

export interface WireRequestSnapshot {
  provider?: unknown;
  captured_at?: unknown;
  message_count?: unknown;
  tool_count?: unknown;
  request?: unknown;
}

export interface RequestMessageTokenStat {
  index: number;
  role: string;
  label: string;
  source: "system" | "messages" | "contents";
  chars: number;
  tokens: number;
  parts: number;
}

export interface RequestTokenSummary {
  messages: RequestMessageTokenStat[];
  totalChars: number;
  totalTokens: number;
  note: string;
  source?: string;
}

export interface CurrentTextTokenSummary {
  source: string;
  messages: number;
  totalChars: number;
  totalTokens: number;
}

export interface ScaffoldTokenStat {
  id: string;
  type: string;
  label: string;
  summary: string;
  coord: string;
  tokens: number;
  source: "rendered" | "estimated";
}

export interface ComponentProjectionStat {
  id: string;
  kind: string;
  owner: string;
  lifecycle: string;
  revision: number | null;
  stateTokens: number;
  projectionTokens: number;
  totalTokens: number;
  stateChars: number;
  projectionChars: number;
  totalChars: number;
  view: string | null;
}

export interface TokenTimelinePoint {
  index: number;
  label: string;
  turnId: string | null;
  cycle: number | null;
  provider: string | null;
  model: string | null;
  capturedAt: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  chars: number;
  messages: number;
  estimated: boolean;
}

export interface TransactionTraceStat {
  id: string;
  phase: string;
  transactionIndex: number | null;
  turnId: string | null;
  requestId: string | null;
  createdAt: string | null;
  hasPact: boolean;
  hasProviderRequest: boolean;
  hasProviderResponse: boolean;
  eventCount: number;
  mutationCount: number;
}

export interface ContextDashboardStats {
  coreRequestCount: number;
  coreProviderCalls: number | null;
  coreOutboundCalls: number | null;
  overseerRequestCount: number;
  overseerWakeCount: number;
  overseerInterventionCount: number;
  overseerBreakpointCount: number;
  overseerErrorCount: number;
  totalTimelineTokens: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  peakRequest: TokenTimelinePoint | null;
  requestCaptured: boolean;
  lastOverseerEvent: OverseerEvent | null;
}

export interface NormalizedPactStats {
  nodeCount: number;
  blobCount: number;
  originalBytes: number;
  normalizedBytes: number;
}

export interface ComparableContextMessage {
  index: number;
  label: string;
  role: string;
  id?: string | null;
  text: string;
  chars: number;
  tokens: number;
  source: "pact" | "request";
}

export interface ContextExplorerRuntime {
  snapshot: ContextSnapshot | null;
  inFlight: boolean;
  sessionId: string | null;
  messageCount: number;
  toolCallCount: number;
  pendingCount: number;
  queuedAddCount: number;
  queuedRemovalCount: number;
  activeProfileId: string | null;
  overseerStatus?: {
    phase: string;
    label: string;
    detail: string | null;
    active: boolean;
    error: string | null;
    timestamp: number;
    durationMs: number | null;
    taskId: string | null;
    result: Record<string, unknown> | null;
  } | null;
  refreshContext: () => Promise<ContextSnapshot | null>;
}


export function appendOverseerEvent(
  previous: OverseerEvent[],
  event: OverseerEvent,
): OverseerEvent[] {
  const key = overseerEventKey(event);
  const withoutExisting = previous.filter((item) => overseerEventKey(item) !== key);
  return [...withoutExisting, event].slice(-80);
}

export function overseerEventKey(event: OverseerEvent): string {
  return [
    event.session_id ?? "",
    event.task_id ?? "",
    event.trigger_id ?? "",
    event.phase ?? "",
    event.timestamp_ms ?? "",
  ].join(":");
}

export function formatOverseerLifecycleText(
  events: OverseerEvent[],
  status: ContextExplorerRuntime["overseerStatus"],
  maxChars: number,
): string {
  const lines: string[] = [];
  if (status) {
    lines.push(
      `current ${status.label}${status.detail ? ` — ${status.detail}` : ""}`,
    );
  }
  for (const event of events) {
    const parts = [
      formatOverseerTime(event.timestamp_ms),
      event.phase || "event",
      event.kind || "wake",
      event.reason ? `reason=${event.reason}` : null,
      event.branch_id ? `branch=${event.branch_id}` : null,
      event.run_id ? `run=${event.run_id}` : null,
      event.duration_ms != null ? `${event.duration_ms}ms` : null,
      event.error ? `error=${event.error}` : null,
    ].filter(Boolean);
    lines.push(parts.join(" · "));
  }
  return truncateDebugText(lines.join("\n"), maxChars);
}

export function formatOverseerTime(value: unknown): string {
  const timestamp = typeof value === "number" && Number.isFinite(value) ? value : null;
  if (timestamp == null) return "-";
  return new Date(timestamp).toLocaleTimeString();
}

export function overseerPhaseClass(phase: string): string {
  if (phase === "error") {
    return "rounded bg-destructive/15 px-1.5 py-0.5 font-mono text-[10px] text-destructive";
  }
  if (phase === "start") {
    return "rounded bg-amber-300/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-200";
  }
  if (phase === "end") {
    return "rounded bg-emerald-400/15 px-1.5 py-0.5 font-mono text-[10px] text-emerald-200";
  }
  return "rounded bg-accent px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground";
}

export function extractOverseerRequests(
  snapshot: unknown,
  events: OverseerEvent[],
): unknown[] {
  const found: unknown[] = [];
  collectOverseerRequestValues(snapshot, found, 0);
  for (const event of events) {
    collectOverseerRequestValues(event.result, found, 0);
  }
  return found;
}

export function collectOverseerRequestValues(
  value: unknown,
  found: unknown[],
  depth: number,
): void {
  if (value == null || depth > 7) return;
  if (Array.isArray(value)) {
    for (const item of value) collectOverseerRequestValues(item, found, depth + 1);
    return;
  }
  if (typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    const lowered = key.toLowerCase();
    const looksLikeRequestLog =
      lowered.includes("provider_request") ||
      lowered.includes("request_log") ||
      lowered.includes("outbound_ai_request") ||
      lowered.includes("wire_request");
    if (looksLikeRequestLog) {
      if (Array.isArray(child)) found.push(...child);
      else if (child != null) found.push(child);
      continue;
    }
    collectOverseerRequestValues(child, found, depth + 1);
  }
}

export function OverseerLifecycleContent({
  events,
  status,
  snapshot,
  fallbackText,
}: {
  events: OverseerEvent[];
  status: ContextExplorerRuntime["overseerStatus"];
  snapshot: unknown;
  fallbackText: string;
}) {
  if (events.length === 0 && !status && !snapshot) {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-3 text-xs">
      {status ? (
        <div className="mb-3 rounded-md border border-amber-300/30 bg-amber-300/10 px-3 py-2 text-amber-100">
          <div className="flex items-center justify-between gap-3">
            <span className="font-medium">{status.label}</span>
            <span className="font-mono text-[10px] text-amber-100/70">
              {formatOverseerTime(status.timestamp)}
            </span>
          </div>
          {status.detail ? (
            <div className="mt-1 text-[11px] text-amber-100/75">{status.detail}</div>
          ) : null}
        </div>
      ) : null}
      {events.length > 0 ? (
        <div className="space-y-2">
          {events.map((event, index) => (
            <div
              key={`${event.trigger_id ?? "overseer"}:${event.phase}:${event.timestamp_ms ?? index}:${index}`}
              className="rounded-md border border-border/70 bg-card/70 px-3 py-2"
            >
              <div className="flex items-center gap-2">
                <span className={overseerPhaseClass(event.phase)}>
                  {event.phase || "event"}
                </span>
                <span className="font-medium text-foreground">
                  {event.kind || "wake"}
                </span>
                <span className="ml-auto font-mono text-[10px] text-muted-foreground">
                  {formatOverseerTime(event.timestamp_ms)}
                </span>
              </div>
              <div className="mt-1 grid gap-1 font-mono text-[11px] text-muted-foreground">
                {event.reason ? <span>reason: {event.reason}</span> : null}
                {event.branch_id ? <span>branch: {event.branch_id}</span> : null}
                {event.run_id ? <span>run: {event.run_id}</span> : null}
                {event.trigger_id ? <span>trigger: {event.trigger_id}</span> : null}
                {event.duration_ms != null ? (
                  <span>duration: {event.duration_ms}ms</span>
                ) : null}
                {event.error ? <span className="text-destructive">{event.error}</span> : null}
              </div>
              {event.result ? (
                <details className="mt-2 rounded border border-border/60 bg-background/50">
                  <summary className="cursor-pointer px-2 py-1 text-[11px] text-muted-foreground">
                    result
                  </summary>
                  <div className="border-t border-border/60 p-2 font-mono text-[11px] leading-5">
                    <JsonValueNode
                      value={event.result}
                      depth={0}
                      root
                      expandAll={false}
                    />
                  </div>
                </details>
              ) : null}
            </div>
          ))}
        </div>
      ) : (
        <div className="text-sm text-muted-foreground">
          No lifecycle events have arrived in this Context Explorer view yet.
        </div>
      )}
    </div>
  );
}

export function JsonValueNode({
  expandAll,
  name,
  value,
  depth,
  root = false,
}: {
  expandAll: boolean;
  name?: string;
  value: unknown;
  depth: number;
  root?: boolean;
}) {
  const paddingLeft = depth * 14;
  if (!isJsonBranch(value)) {
    const readableString = isReadableJsonString(name, value);
    return (
      <div
        className={`rounded px-1 py-0.5 hover:bg-accent/30 ${
          readableString ? "whitespace-normal" : "whitespace-nowrap"
        }`}
        style={{ paddingLeft }}
      >
        <JsonPropertyName name={name} />
        <JsonPrimitive value={value} readable={readableString} />
      </div>
    );
  }

  const entries = jsonEntries(value);
  const empty = entries.length === 0;
  const openToken = Array.isArray(value) ? "[" : "{";
  const closeToken = Array.isArray(value) ? "]" : "}";
  const summary = jsonBranchSummary(value, entries.length);

  if (empty) {
    return (
      <div
        className="whitespace-nowrap rounded px-1 py-0.5 hover:bg-accent/30"
        style={{ paddingLeft }}
      >
        <JsonPropertyName name={name} />
        <span className="text-muted-foreground">{openToken}{closeToken}</span>
      </div>
    );
  }

  return (
    <details className="group rounded" open={expandAll || root || depth < 1}>
      <summary
        className="cursor-pointer list-none whitespace-nowrap rounded px-1 py-0.5 hover:bg-accent/30"
        style={{ paddingLeft }}
      >
        <span className="mr-1 inline-block w-3 text-muted-foreground transition-transform group-open:rotate-90">
          ›
        </span>
        <JsonPropertyName name={name} />
        <span className="text-muted-foreground">{openToken}</span>
        <span className="ml-2 text-[10px] text-muted-foreground">{summary}</span>
      </summary>
      <div className="py-0.5">
        {entries.map(([key, child], index) => (
          <JsonValueNode
            key={`${key}-${index}`}
            expandAll={expandAll}
            name={Array.isArray(value) ? undefined : key}
            value={child}
            depth={depth + 1}
          />
        ))}
      </div>
      <div
        className="whitespace-nowrap px-1 py-0.5 text-muted-foreground"
        style={{ paddingLeft }}
      >
        {closeToken}
      </div>
    </details>
  );
}

export function JsonPropertyName({ name }: { name?: string }) {
  if (name == null) return null;
  return (
    <>
      <span className="text-sky-300">"{name}"</span>
      <span className="text-muted-foreground">: </span>
    </>
  );
}

export function JsonPrimitive({
  value,
  readable = false,
}: {
  value: unknown;
  readable?: boolean;
}) {
  if (typeof value === "string") {
    if (readable) {
      return (
        <pre className="mt-1 max-w-[84ch] whitespace-pre-wrap break-words rounded-md border border-border/70 bg-background/70 px-2 py-1.5 font-mono text-[11px] leading-5 text-foreground/85">
          {value}
        </pre>
      );
    }
    return <span className="text-emerald-300">"{escapeJsonString(value)}"</span>;
  }
  if (typeof value === "number") {
    return <span className="text-amber-300">{String(value)}</span>;
  }
  if (typeof value === "boolean") {
    return <span className="text-violet-300">{String(value)}</span>;
  }
  if (value == null) {
    return <span className="text-muted-foreground">null</span>;
  }
  return <span className="text-muted-foreground">{String(value)}</span>;
}

export function isReadableJsonString(name: string | undefined, value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length >= 96 || /[\n\r]/.test(value)) return true;
  const key = name?.toLowerCase() ?? "";
  return (
    value.length >= 48 &&
    (key.includes("content") ||
      key.includes("text") ||
      key.includes("message") ||
      key.includes("prompt") ||
      key.includes("instruction"))
  );
}

export function isJsonBranch(value: unknown): value is Record<string, unknown> | unknown[] {
  return value != null && typeof value === "object";
}

export function jsonEntries(value: Record<string, unknown> | unknown[]): Array<[string, unknown]> {
  if (Array.isArray(value)) {
    return value.map((child, index) => [String(index), child]);
  }
  return Object.entries(value);
}

export function jsonBranchSummary(
  value: Record<string, unknown> | unknown[],
  count: number,
): string {
  const label = Array.isArray(value)
    ? count === 1 ? "item" : "items"
    : count === 1 ? "property" : "properties";
  return `${count} ${label}`;
}

export function objectValue(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function escapeJsonString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

export function PactXmlNode({
  expandAll,
  node,
  depth,
  root = false,
}: {
  expandAll: boolean;
  node: Record<string, unknown>;
  depth: number;
  root?: boolean;
}) {
  const name = pactElementName(node, root);
  const attrs = pactAttributeEntries(node);
  const children = orderedPactChildrenForDisplay(
    Array.isArray(node.children) ? node.children : [],
  );
  const content = typeof node.content === "string" ? node.content : "";
  const org = typeof node.org === "string" ? node.org : "";
  const truncatedChildren =
    typeof node.children_truncated === "number" ? node.children_truncated : 0;
  const hasBody =
    children.length > 0 || Boolean(content) || Boolean(org) || truncatedChildren > 0;
  const color = pactNameColor(name);
  const cycleTone = pactCycleTone(node.cycle);
  const summaryMeta = summarizePactNode(
    node,
    children.length,
    content,
    org,
    truncatedChildren,
  );
  const paddingLeft = depth * 14;

  if (!hasBody) {
    return (
      <div
        className={`whitespace-nowrap rounded border-l px-1 py-0.5 hover:bg-accent/30 ${cycleTone.border}`}
        style={{ paddingLeft }}
      >
        <span className="text-muted-foreground">&lt;</span>
        <span className={color}>{name}</span>
        <PactAttrList attrs={attrs} />
        <span className="text-muted-foreground"> /&gt;</span>
        {cycleTone.label && (
          <span className={`ml-2 rounded px-1 text-[10px] ${cycleTone.badge}`}>
            {cycleTone.label}
          </span>
        )}
      </div>
    );
  }

  return (
    <details
      className={`group rounded border-l ${cycleTone.border}`}
      open={expandAll || depth < 2}
    >
      <summary
        className="cursor-pointer list-none whitespace-nowrap rounded px-1 py-0.5 hover:bg-accent/30"
        style={{ paddingLeft }}
      >
        <span className="mr-1 inline-block w-3 text-muted-foreground transition-transform group-open:rotate-90">
          ›
        </span>
        <span className="text-muted-foreground">&lt;</span>
        <span className={color}>{name}</span>
        <PactAttrList attrs={attrs} />
        <span className="text-muted-foreground">&gt;</span>
        {cycleTone.label && (
          <span className={`ml-2 rounded px-1 text-[10px] ${cycleTone.badge}`}>
            {cycleTone.label}
          </span>
        )}
        {summaryMeta && (
          <span className="ml-2 text-[10px] text-muted-foreground">
            {summaryMeta}
          </span>
        )}
      </summary>
      <div className="py-0.5">
        {org && (
          <PactTextBlock depth={depth + 1} name="Org" text={org} />
        )}
        {content && (
          <PactContentBlock depth={depth + 1} text={content} />
        )}
        {children.map((child, index) => {
          if (!child || typeof child !== "object") {
            return null;
          }
          return (
            <PactXmlNode
              key={pactNodeKey(child as Record<string, unknown>, index)}
              expandAll={expandAll}
              node={child as Record<string, unknown>}
              depth={depth + 1}
            />
          );
        })}
        {truncatedChildren > 0 && (
          <div
            className="px-1 py-0.5 text-muted-foreground"
            style={{ paddingLeft: (depth + 1) * 14 }}
          >
            &lt;!-- {truncatedChildren} children omitted from snapshot --&gt;
          </div>
        )}
      </div>
      <div
        className="whitespace-nowrap px-1 py-0.5"
        style={{ paddingLeft }}
      >
        <span className="text-muted-foreground">&lt;/</span>
        <span className={color}>{name}</span>
        <span className="text-muted-foreground">&gt;</span>
      </div>
    </details>
  );
}

export function orderedPactChildrenForDisplay(children: unknown[]): unknown[] {
  const ordered: unknown[] = [];
  let messageRun: unknown[] = [];

  const flushMessageRun = () => {
    if (messageRun.length === 0) return;
    ordered.push(
      ...messageRun.sort((left, right) => {
        const leftRecord = objectValue(left);
        const rightRecord = objectValue(right);
        const leftDepth = leftRecord ? pactTurnDepth(leftRecord) : null;
        const rightDepth = rightRecord ? pactTurnDepth(rightRecord) : null;
        if (leftDepth == null || rightDepth == null) return 0;
        return rightDepth - leftDepth;
      }),
    );
    messageRun = [];
  };

  for (const child of children) {
    const record = objectValue(child);
    if (record && isPactMessageTurnNode(record)) {
      messageRun.push(child);
      continue;
    }
    flushMessageRun();
    ordered.push(child);
  }
  flushMessageRun();
  return ordered;
}

export function PactAttrList({ attrs }: { attrs: Array<[string, string]> }) {
  if (attrs.length === 0) return null;
  return (
    <>
      {attrs.map(([key, value]) => (
        <span key={key}>
          {" "}
          <span className="text-amber-300/90">{key}</span>
          <span className="text-muted-foreground">=</span>
          <span className="text-emerald-300/90">"{value}"</span>
        </span>
      ))}
    </>
  );
}

export function PactTextBlock({
  depth,
  name,
  text,
}: {
  depth: number;
  name: string;
  text: string;
}) {
  const paddingLeft = depth * 14;
  return (
    <div className="py-0.5">
      <div className="whitespace-nowrap px-1" style={{ paddingLeft }}>
        <span className="text-muted-foreground">&lt;</span>
        <span className="text-sky-300">{name}</span>
        <span className="text-muted-foreground">&gt;</span>
      </div>
      <pre
        className="overflow-x-auto whitespace-pre-wrap px-1 text-muted-foreground"
        style={{ paddingLeft: (depth + 1) * 14 }}
      >
        {text}
      </pre>
      <div className="whitespace-nowrap px-1" style={{ paddingLeft }}>
        <span className="text-muted-foreground">&lt;/</span>
        <span className="text-sky-300">{name}</span>
        <span className="text-muted-foreground">&gt;</span>
      </div>
    </div>
  );
}

export function PactContentBlock({
  depth,
  text,
}: {
  depth: number;
  text: string;
}) {
  return (
    <pre
      className="overflow-x-auto whitespace-pre-wrap px-1 py-0.5 text-foreground/80"
      style={{ paddingLeft: depth * 14 }}
    >
      {text}
    </pre>
  );
}

export function normalizeWireRequest(value: unknown): WireRequestSnapshot | null {
  if (!value || typeof value !== "object") return null;
  return value as WireRequestSnapshot;
}

export function buildTraditionalSnapshotPayload(snapshot: ContextSnapshot | null): unknown {
  if (!snapshot) return null;
  return {
    episode: snapshot.episode,
    provider: snapshot.provider ?? null,
    usage: snapshot.usage ?? null,
    messages: snapshot.messages ?? [],
    active: snapshot.active ?? null,
    history: snapshot.history ?? [],
    scaffolds: snapshot.scaffolds ?? [],
  };
}

export function extractPactComparableMessages(value: unknown): ComparableContextMessage[] {
  const root = objectValue(value);
  if (!root) return [];
  const turns: Record<string, unknown>[] = [];

  const visit = (node: unknown) => {
    const record = objectValue(node);
    if (!record) return;
    if (isPactMessageTurnNode(record)) turns.push(record);
    for (const child of arrayValue(record.children)) visit(child);
    const content = record.content;
    if (Array.isArray(content)) {
      for (const child of content) visit(child);
    }
  };

  visit(root);

  const chronologicalTurns = [...turns].sort((left, right) => {
    const leftDepth = pactTurnDepth(left);
    const rightDepth = pactTurnDepth(right);
    if (leftDepth == null || rightDepth == null) return 0;
    // PACT depth 0 is the present message. Chronological transcript order is
    // oldest history first, then newer history, then d0 last.
    return rightDepth - leftDepth;
  });

  return chronologicalTurns
    .map((turn) => {
      const text = collectPactMessageText(turn);
      if (!text) return null;
      const role = stringValue(turn.role) ?? stringValue(turn.author) ?? "message";
      const id = stringValue(turn.id);
      return {
        turn,
        role,
        id,
        text,
      };
    })
    .filter((message): message is {
      turn: Record<string, unknown>;
      role: string;
      id: string | null;
      text: string;
    } => message != null)
    .map((message, index) => ({
      index,
      label: `${index + 1}. ${pactElementName(message.turn, false)}`,
      role: message.role,
      id: message.id,
      text: message.text,
      chars: message.text.length,
      tokens: estimateTokenCountFromChars(message.text.length),
      source: "pact",
    }));
}

export function pactTurnDepth(turn: Record<string, unknown>): number | null {
  const rawDepth = turn.depth ?? turn.pactDepth ?? turn.pact_depth;
  if (typeof rawDepth === "number" && Number.isFinite(rawDepth)) return rawDepth;
  if (typeof rawDepth === "string" && rawDepth.trim() !== "") {
    const parsed = Number(rawDepth);
    if (Number.isFinite(parsed)) return parsed;
  }
  const nodeType = stringValue(turn.nodeType) ?? stringValue(turn.type);
  if (nodeType === "^ah") return 0;
  return null;
}

export function extractRequestComparableMessages(value: unknown): ComparableContextMessage[] {
  const root = objectValue(value);
  if (!root) return [];
  const messages: ComparableContextMessage[] = [];

  const pushMessage = (
    label: string,
    role: string,
    payload: unknown,
  ) => {
    const text = requestComparableText(payload);
    messages.push({
      index: messages.length,
      label,
      role,
      id: null,
      text,
      chars: text.length,
      tokens: estimateTokenCountFromChars(text.length),
      source: "request",
    });
  };

  const system = root.system ?? root.system_instruction ?? root.systemInstruction;
  if (system != null) {
    pushMessage("system", "system", system);
  }

  const requestMessages = arrayValue(root.messages);
  if (requestMessages.length > 0) {
    requestMessages.forEach((message, index) => {
      pushMessage(
        `#${index}`,
        requestMessageRole(message),
        requestMessagePayload(message),
      );
    });
    return messages;
  }

  const contents = arrayValue(root.contents);
  if (contents.length > 0) {
    contents.forEach((content, index) => {
      pushMessage(
        `content ${index}`,
        requestMessageRole(content),
        requestMessagePayload(content),
      );
    });
    return messages;
  }

  const nestedRequest = objectValue(root.request);
  const nestedMessages = arrayValue(nestedRequest?.messages);
  if (nestedMessages.length > 0) {
    nestedMessages.forEach((message, index) => {
      pushMessage(
        `request #${index}`,
        requestMessageRole(message),
        requestMessagePayload(message),
      );
    });
  }

  const nestedContents = arrayValue(nestedRequest?.contents);
  nestedContents.forEach((content, index) => {
    pushMessage(
      `request content ${index}`,
      requestMessageRole(content),
      requestMessagePayload(content),
    );
  });

  return messages;
}

export function isPactMessageTurnNode(node: Record<string, unknown>): boolean {
  const nodeType = stringValue(node.nodeType) ?? stringValue(node.type);
  return nodeType === "message_turn" || nodeType === "^ah" || nodeType === "MessageTurn";
}

export function isPactComparableSkipNode(node: Record<string, unknown>): boolean {
  const nodeType = stringValue(node.nodeType) ?? stringValue(node.type) ?? "";
  if (
    [
      "tool_call",
      "ToolCall",
      "scaffold_call",
      "tool_result",
      "ToolResult",
      "scaffold_result",
    ].includes(nodeType)
  ) {
    return true;
  }
  const scaffold = stringValue(node.scaffold);
  if (scaffold) return true;
  const metadata = objectValue(node.metadata);
  const aux = objectValue(metadata?.aux);
  return aux?.scaffold === "true";
}

export function collectPactMessageText(turn: Record<string, unknown>): string {
  const parts: string[] = [];
  const visit = (node: unknown) => {
    const record = objectValue(node);
    if (!record || isPactComparableSkipNode(record)) return;

    const content = record.content;
    if (typeof content === "string") {
      parts.push(content);
      return;
    }

    const org = record.org;
    if (typeof org === "string") {
      parts.push(org);
    } else {
      const orgObject = objectValue(org);
      const orgText = orgObject?.text;
      if (typeof orgText === "string") parts.push(orgText);
    }

    for (const child of arrayValue(record.children)) visit(child);
    if (Array.isArray(content)) {
      for (const child of content) visit(child);
    }
  };

  visit(turn);
  return parts.join("").trim();
}

export function requestComparableText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value.map(requestComparableText).filter(Boolean).join("\n");
  }

  const record = objectValue(value);
  if (!record) return "";

  const textLike = record.text ?? record.input ?? record.output;
  if (typeof textLike === "string") return textLike;

  const content = record.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return requestComparableText(content);

  const parts = record.parts ?? record.contents;
  if (Array.isArray(parts)) return requestComparableText(parts);

  try {
    return JSON.stringify(record, null, 2);
  } catch {
    return String(record);
  }
}

export function normalizeComparableText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

export function formatComparisonDebugValue(
  pactMessages: ComparableContextMessage[],
  requestMessages: ComparableContextMessage[],
  maxChars: number,
): string {
  const rowCount = Math.max(pactMessages.length, requestMessages.length);
  if (rowCount === 0) return "";
  const lines: string[] = [];
  lines.push("PACT TEXT VS PROVIDER REQUEST");
  lines.push(`PACT messages: ${pactMessages.length}`);
  lines.push(`Request messages: ${requestMessages.length}`);
  lines.push("");
  for (let index = 0; index < rowCount; index += 1) {
    const pact = pactMessages[index];
    const request = requestMessages[index];
    lines.push(`--- Pair ${index + 1} ---`);
    lines.push(`[PACT] ${pact ? `${pact.role} ${pact.id ?? ""}`.trim() : "(missing)"}`);
    lines.push(pact?.text ?? "");
    lines.push(`[REQUEST] ${request ? request.role : "(missing)"}`);
    lines.push(request?.text ?? "");
    lines.push("");
  }
  return truncateDebugText(lines.join("\n"), maxChars);
}

export function latestOutboundRequestMetrics(
  recordsValue: unknown,
  selectedRequestIndex: number | null = null,
): {
  chars: number;
  tokens: number;
  messages: number;
  bodyChars: number | null;
  messageMetrics: RequestMessageTokenStat[];
} | null {
  const records = arrayValue(recordsValue);
  const preferred =
    selectedRequestIndex == null
      ? null
      : records.find((item) => numberValue(objectValue(item)?.request_index) === selectedRequestIndex);
  if (preferred) {
    const metrics = requestMetricsFromRecord(preferred);
    if (metrics) return metrics;
  }
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const metrics = requestMetricsFromRecord(records[index]);
    if (metrics) return metrics;
  }
  return null;
}

export function extractTransactionTraceStats(value: unknown): TransactionTraceStat[] {
  return arrayValue(value)
    .map((item, index) => {
      const record = objectValue(item);
      if (!record) return null;
      const phase = stringValue(record.phase) ?? "unknown";
      const pactRef =
        objectValue(record.pact_ref) ??
        objectValue(record.final_pact_ref) ??
        objectValue(record.pre_request_ref) ??
        objectValue(record.post_response_ref);
      const providerRequestRef =
        objectValue(record.provider_request_ref) ??
        objectValue(record.request_ref);
      const providerResponseRef =
        objectValue(record.provider_response_ref) ??
        objectValue(record.response_ref);
      const events = Array.isArray(record.events) ? record.events : [];
      const mutations = Array.isArray(record.mutations) ? record.mutations : [];
      return {
        id: stringValue(record.trace_id) ?? stringValue(record.id) ?? `trace-${index}`,
        phase,
        transactionIndex: numberValue(record.transaction_index),
        turnId: stringValue(record.turn_id),
        requestId: stringValue(record.request_id),
        createdAt: stringValue(record.created_at) ?? stringValue(record.timestamp),
        hasPact: Boolean(pactRef),
        hasProviderRequest: Boolean(providerRequestRef),
        hasProviderResponse: Boolean(providerResponseRef),
        eventCount: events.length,
        mutationCount: mutations.length,
      };
    })
    .filter((item): item is TransactionTraceStat => item != null);
}

export function formatTransactionTraceText(traces: TransactionTraceStat[]): string {
  if (traces.length === 0) return "";
  const phaseCounts = traces.reduce<Record<string, number>>((acc, trace) => {
    acc[trace.phase] = (acc[trace.phase] ?? 0) + 1;
    return acc;
  }, {});
  const lines = [
    `transaction_traces=${traces.length}`,
    `phases=${Object.entries(phaseCounts)
      .map(([phase, count]) => `${phase}:${count}`)
      .join(" ")}`,
    "",
  ];
  for (const trace of traces.slice(-24)) {
    lines.push(
      [
        `#${trace.transactionIndex ?? "-"}`,
        trace.phase,
        trace.turnId ? `turn=${trace.turnId}` : "",
        trace.requestId ? `request=${trace.requestId}` : "",
        trace.hasPact ? "pact" : "",
        trace.hasProviderRequest ? "provider_request" : "",
        trace.hasProviderResponse ? "provider_response" : "",
        trace.eventCount ? `events=${trace.eventCount}` : "",
        trace.mutationCount ? `mutations=${trace.mutationCount}` : "",
      ]
        .filter(Boolean)
        .join(" "),
    );
  }
  return lines.join("\n");
}

export function requestMetricsFromRecord(value: unknown): {
  chars: number;
  tokens: number;
  messages: number;
  bodyChars: number | null;
  messageMetrics: RequestMessageTokenStat[];
} | null {
  const record = objectValue(value);
  if (!record) return null;
  const tokens =
    numberValue(record.request_tokens_estimate) ??
    numberValue(record.request_tokens) ??
    numberValue(record.input_tokens) ??
    numberValue(record.prompt_tokens);
  const chars =
    numberValue(record.request_visible_chars) ??
    numberValue(record.request_chars) ??
    numberValue(record.request_body_chars);
  if (tokens == null && chars == null) return null;
  const resolvedChars = chars ?? (tokens != null ? tokens * 4 : 0);
  return {
    chars: resolvedChars,
    tokens: tokens ?? estimateTokenCountFromChars(resolvedChars),
    messages: numberValue(record.request_message_count) ?? 0,
    bodyChars: numberValue(record.request_body_chars),
    messageMetrics: normalizeRequestMessageMetrics(record.request_message_metrics),
  };
}

export function summarizeActualRequestTokens(
  value: unknown,
  actualEgress: ReturnType<typeof latestOutboundRequestMetrics> = null,
): RequestTokenSummary | null {
  const messages = extractActualRequestMessages(value);
  const accountingMessages =
    actualEgress?.messageMetrics && actualEgress.messageMetrics.length > 0
      ? actualEgress.messageMetrics
      : messages;
  const previewChars = messages.reduce((sum, message) => sum + message.chars, 0);
  const previewTokens = messages.reduce((sum, message) => sum + message.tokens, 0);
  if (messages.length === 0 && !actualEgress) return null;
  const totalChars = actualEgress?.chars ?? previewChars;
  const totalTokens = actualEgress?.tokens ?? previewTokens;
  const requestMessages =
    accountingMessages.length > 0
      ? accountingMessages
      : [
          {
            index: 0,
            label: "egress",
            source: "messages" as const,
            role: "request",
            chars: totalChars,
            tokens: totalTokens,
            parts: actualEgress?.messages ?? 0,
          },
        ];
  return {
    messages: requestMessages,
    totalChars,
    totalTokens,
    note: actualEgress
      ? `Estimated from the full outbound HTTP payload Lens counted at send time; preview below may be redacted/truncated. ${
          actualEgress.bodyChars != null
            ? `serialized body ${formatNumber(actualEgress.bodyChars)} chars.`
            : ""
        }`
      : "Estimated from the redacted outbound request Lens captured, using chars/4 so every provider shape works.",
    source: actualEgress ? "outbound_http_payload" : "redacted_preview",
  };
}

export function buildRequestTokenTimeline(
  recordsValue: unknown,
  currentRequestPayload: unknown,
  currentSummary: RequestTokenSummary | null,
): TokenTimelinePoint[] {
  const records = arrayValue(recordsValue);
  const points = records
    .map((record, index) => buildTokenTimelinePoint(record, index))
    .filter((point): point is TokenTimelinePoint => point != null);

  if (points.length > 0) return points;

  if (!currentSummary) return [];
  const root = objectValue(currentRequestPayload);
  return [
    {
      index: 0,
      label: "current",
      turnId: null,
      cycle: null,
      provider: stringValue(root?.provider),
      model: stringValue(root?.model),
      capturedAt: null,
      inputTokens: currentSummary.totalTokens,
      outputTokens: 0,
      totalTokens: currentSummary.totalTokens,
      chars: currentSummary.totalChars,
      messages: currentSummary.messages.length,
      estimated: true,
    },
  ];
}

export function buildContextDashboardStats({
  events,
  overseerRequests,
  providerRequest,
  snapshot,
  tokenTimeline,
}: {
  events: OverseerEvent[];
  overseerRequests: unknown[];
  providerRequest: WireRequestSnapshot | null;
  snapshot: ContextSnapshot | null;
  tokenTimeline: TokenTimelinePoint[];
}): ContextDashboardStats {
  const totalInputTokens = tokenTimeline.reduce(
    (sum, point) => sum + point.inputTokens,
    0,
  );
  const totalOutputTokens = tokenTimeline.reduce(
    (sum, point) => sum + point.outputTokens,
    0,
  );
  const peakRequest = tokenTimeline.reduce<TokenTimelinePoint | null>(
    (best, point) => (!best || point.totalTokens > best.totalTokens ? point : best),
    null,
  );
  return {
    coreRequestCount: tokenTimeline.length,
    coreProviderCalls: snapshot?.usage?.provider_requests ?? null,
    coreOutboundCalls: snapshot?.usage?.outbound_ai_requests ?? null,
    overseerRequestCount: overseerRequests.length,
    overseerWakeCount: events.filter(isOverseerWakeEvent).length,
    overseerInterventionCount: events.filter(isOverseerInterventionEvent).length,
    overseerBreakpointCount: events.filter(isOverseerBreakpointEvent).length,
    overseerErrorCount: events.filter((event) => event.phase === "error" || Boolean(event.error)).length,
    totalTimelineTokens: totalInputTokens + totalOutputTokens,
    totalInputTokens,
    totalOutputTokens,
    peakRequest,
    requestCaptured: providerRequest?.request != null || tokenTimeline.length > 0,
    lastOverseerEvent: events.length > 0 ? events[events.length - 1] : null,
  };
}

export function extractScaffoldTokenStats(snapshot: ContextSnapshot | null): ScaffoldTokenStat[] {
  const scaffolds = snapshot?.scaffolds ?? [];
  const stats = scaffolds.map((scaffold): ScaffoldTokenStat => {
    const state = objectValue(scaffold.state);
    const explicitTokens = numberValue(state?.tokens);
    const tokens =
      explicitTokens != null
        ? Math.max(0, Math.round(explicitTokens))
        : estimateTokenCountFromChars(JSON.stringify(scaffold).length);
    return {
      id: scaffold.id || "?",
      type: scaffold.type || "scaffold",
      label: scaffold.type || scaffold.id || "scaffold",
      summary: scaffold.summary || "",
      coord: scaffold.coord || "",
      tokens,
      source: explicitTokens != null ? "rendered" : "estimated",
    };
  });

  stats.sort((a, b) => {
    if (b.tokens !== a.tokens) return b.tokens - a.tokens;
    return a.label.localeCompare(b.label);
  });
  return stats;
}

export function extractComponentProjectionStats(
  debug: ContextSnapshot["context_debug"],
): ComponentProjectionStat[] {
  const projection = objectValue(debug?.component_projection);
  const components = Array.isArray(projection?.components)
    ? projection.components
    : [];
  const stats = components.flatMap((component): ComponentProjectionStat[] => {
    const record = objectValue(component);
    if (!record) return [];
    const sizes = objectValue(record.sizes);
    const stateSize = objectValue(sizes?.state);
    const projectionSize = objectValue(sizes?.projection);
    const totalSize = objectValue(sizes?.total);
    const payload = objectValue(record.projection);
    return [
      {
        id: stringValue(record.component_id) ?? "?",
        kind: stringValue(record.kind) ?? "component",
        owner: stringValue(record.owner) ?? "-",
        lifecycle: stringValue(record.lifecycle) ?? "-",
        revision: numberValue(record.revision),
        stateTokens: numberValue(stateSize?.token_estimate) ?? 0,
        projectionTokens: numberValue(projectionSize?.token_estimate) ?? 0,
        totalTokens: numberValue(totalSize?.token_estimate) ?? 0,
        stateChars: numberValue(stateSize?.chars) ?? 0,
        projectionChars: numberValue(projectionSize?.chars) ?? 0,
        totalChars: numberValue(totalSize?.chars) ?? 0,
        view: stringValue(payload?.view),
      },
    ];
  });
  stats.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens;
    return a.id.localeCompare(b.id);
  });
  return stats;
}

export function formatComponentProjectionText(
  stats: ComponentProjectionStat[],
  transactions: unknown[],
): string {
  const lines = [
    `components=${stats.length}`,
    `component_transactions=${transactions.length}`,
    "",
  ];
  for (const stat of stats) {
    lines.push(
      `${stat.kind} ${stat.id} rev=${stat.revision ?? "-"} owner=${stat.owner} lifecycle=${stat.lifecycle}`,
    );
    lines.push(
      `  tokens total=${stat.totalTokens} state=${stat.stateTokens} projection=${stat.projectionTokens}`,
    );
    lines.push(
      `  chars total=${stat.totalChars} state=${stat.stateChars} projection=${stat.projectionChars}`,
    );
    if (stat.view) lines.push(`  view=${stat.view}`);
  }
  return lines.join("\n").trim();
}

export function isOverseerWakeEvent(event: OverseerEvent): boolean {
  const text = overseerEventSearchText(event);
  return (
    event.phase === "start" ||
    event.phase === "end" ||
    text.includes("wake") ||
    text.includes("cadence") ||
    text.includes("complete")
  );
}

export function isOverseerInterventionEvent(event: OverseerEvent): boolean {
  const text = overseerEventSearchText(event);
  if (text.includes("intervention") || text.includes("steer")) return true;
  const result = objectValue(event.result);
  if (!result) return false;
  return Boolean(
    hasNonEmptyValue(result.applied_interventions) ||
      hasNonEmptyValue(result.interventions) ||
      hasNonEmptyValue(result.applied_notes) ||
      hasNonEmptyValue(result.applied_goals) ||
      hasNonEmptyValue(result.cleared_tool_calls) ||
      hasNonEmptyValue(result.cleared_notifications),
  );
}

export function isOverseerBreakpointEvent(event: OverseerEvent): boolean {
  const text = overseerEventSearchText(event);
  const result = objectValue(event.result);
  return (
    text.includes("break") ||
    text.includes("pause") ||
    text.includes("block") ||
    text.includes("boundary") ||
    Boolean(result?.blocked)
  );
}

export function overseerEventSearchText(event: OverseerEvent): string {
  return [
    event.phase,
    event.kind,
    event.reason,
    event.error,
    event.trigger_id,
    event.run_id,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function hasNonEmptyValue(value: unknown): boolean {
  if (value == null) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  if (typeof value === "boolean") return value;
  return Boolean(value);
}

export function formatDashboardText({
  normalizedPactStats,
  scaffoldTokenStats,
  sessionId,
  snapshot,
  stats,
}: {
  normalizedPactStats: NormalizedPactStats | null;
  scaffoldTokenStats: ScaffoldTokenStat[];
  sessionId: string | null;
  snapshot: ContextSnapshot | null;
  stats: ContextDashboardStats;
}): string {
  const scaffoldTotal = scaffoldTokenStats.reduce((sum, stat) => sum + stat.tokens, 0);
  const lines = [
    "CONTEXT DASHBOARD",
    `session=${sessionId ?? "-"}`,
    `cycle=${stringValue(snapshot?.episode) ?? "-"}`,
    `provider=${snapshot?.provider ?? "-"}`,
    `core_requests=${stats.coreRequestCount}`,
    `provider_calls=${stats.coreProviderCalls ?? "-"}`,
    `outbound_calls=${stats.coreOutboundCalls ?? "-"}`,
    `overseer_requests=${stats.overseerRequestCount}`,
    `overseer_wakes=${stats.overseerWakeCount}`,
    `interventions=${stats.overseerInterventionCount}`,
    `breakpoints=${stats.overseerBreakpointCount}`,
    `timeline_tokens=${stats.totalTimelineTokens}`,
    `timeline_input=${stats.totalInputTokens}`,
    `timeline_output=${stats.totalOutputTokens}`,
    snapshot?.usage
      ? `session_tokens=${snapshot.usage.total} input=${snapshot.usage.input} output=${snapshot.usage.output} loaded=${snapshot.usage.loaded}`
      : "session_tokens=-",
    normalizedPactStats
      ? `pact_nodes=${normalizedPactStats.nodeCount} pact_blobs=${normalizedPactStats.blobCount} normalized_bytes=${normalizedPactStats.normalizedBytes} original_bytes=${normalizedPactStats.originalBytes}`
      : "pact_stats=-",
    `scaffold_tokens_total=${scaffoldTotal}`,
    ...scaffoldTokenStats.map(
      (stat) =>
        `scaffold_tokens ${stat.type} id=${stat.id} coord=${stat.coord || "-"} tokens=${stat.tokens} source=${stat.source}`,
    ),
    stats.lastOverseerEvent
      ? `last_overseer=${stats.lastOverseerEvent.phase} ${stats.lastOverseerEvent.reason ?? stats.lastOverseerEvent.kind ?? ""}`.trim()
      : "last_overseer=-",
  ];
  return lines.join("\n");
}

export function buildTokenTimelinePoint(
  value: unknown,
  fallbackIndex: number,
): TokenTimelinePoint | null {
  const record = objectValue(value);
  if (!record) return null;

  const requestEnvelope = objectValue(record.provider_request) ?? record;
  const requestPayload = providerPayloadFromRecord(requestEnvelope);
  const summary = summarizeActualRequestTokens(requestPayload);
  const usage = objectValue(record.usage) ?? objectValue(requestEnvelope.usage);
  const requestIndex = numberValue(record.request_index) ?? fallbackIndex;
  const inputTokens =
    numberValue(record.request_tokens_estimate) ??
    numberValue(record.input_tokens) ??
    numberValue(record.request_tokens) ??
    numberValue(record.prompt_tokens) ??
    numberValue(usage?.input_tokens) ??
    numberValue(usage?.input) ??
    summary?.totalTokens ??
    0;
  const outputTokens =
    numberValue(record.output_tokens) ??
    numberValue(record.completion_tokens) ??
    numberValue(usage?.output_tokens) ??
    numberValue(usage?.output) ??
    0;
  const totalTokens =
    numberValue(record.total_tokens) ??
    numberValue(record.tokens) ??
    numberValue(usage?.total_tokens) ??
    numberValue(usage?.total) ??
    inputTokens + outputTokens;
  const chars =
    numberValue(record.request_visible_chars) ??
    numberValue(record.request_chars) ??
    numberValue(record.request_body_chars) ??
    summary?.totalChars ??
    countProviderVisibleChars(requestPayload);
  const messages =
    numberValue(record.request_message_count) ??
    summary?.messages.length ??
    extractActualRequestMessages(requestPayload).length;
  const capturedAt = requestTimestamp(record, requestEnvelope);
  const cycle =
    numberValue(record.cycle) ??
    numberValue(record.episode) ??
    numberValue(record.message_cycle) ??
    numberValue(requestEnvelope.cycle) ??
    numberValue(requestEnvelope.episode) ??
    null;

  if (totalTokens <= 0 && chars <= 0 && messages <= 0) return null;

  return {
    index: requestIndex,
    label: `req ${requestIndex + 1}`,
    turnId:
      stringValue(record.turn_id) ??
      stringValue(requestEnvelope.turn_id) ??
      stringValue(record.turnId) ??
      null,
    cycle,
    provider:
      stringValue(record.provider) ??
      stringValue(requestEnvelope.provider) ??
      null,
    model:
      stringValue(record.model) ??
      stringValue(requestEnvelope.model) ??
      modelFromPayload(requestPayload),
    capturedAt,
    inputTokens,
    outputTokens,
    totalTokens: Math.max(totalTokens, inputTokens + outputTokens),
    chars,
    messages,
    estimated: summary != null || outputTokens === 0,
  };
}

export function providerPayloadFromRecord(record: Record<string, unknown>): unknown {
  if ("request" in record) return record.request;
  if ("payload" in record) return record.payload;
  if ("body" in record) return record.body;
  if ("messages" in record || "contents" in record || "system" in record) {
    return record;
  }
  return null;
}

export function modelFromPayload(value: unknown): string | null {
  const root = objectValue(value);
  if (!root) return null;
  return stringValue(root.model) ?? stringValue(root.model_name);
}

export function requestTimestamp(
  record: Record<string, unknown>,
  requestEnvelope: Record<string, unknown>,
): number | null {
  const raw =
    numberValue(record.at) ??
    numberValue(record.captured_at) ??
    numberValue(record.created_at) ??
    numberValue(requestEnvelope.captured_at) ??
    numberValue(requestEnvelope.created_at);
  if (raw == null) return null;
  return raw < 10_000_000_000 ? raw * 1000 : raw;
}

export function formatTimelineMeta(point: TokenTimelinePoint): string {
  const parts = [
    point.cycle != null ? `cycle ${point.cycle}` : null,
    point.turnId ? `turn ${point.turnId.slice(0, 8)}` : null,
    point.provider,
    point.model,
    point.capturedAt != null ? new Date(point.capturedAt).toLocaleTimeString() : null,
  ].filter(Boolean);
  return parts.join(" · ") || "-";
}

export function formatTokenTimelineText(
  points: TokenTimelinePoint[],
  snapshot: ContextSnapshot | null,
  maxChars: number,
): string {
  if (points.length === 0) return "";
  const totalInput = points.reduce((sum, point) => sum + point.inputTokens, 0);
  const totalOutput = points.reduce((sum, point) => sum + point.outputTokens, 0);
  const lines = [
    "TOKENS OVER TIME",
    `requests: ${points.length}`,
    `timeline input/output: ${totalInput}/${totalOutput}`,
    snapshot?.usage
      ? `session input/output/total: ${snapshot.usage.input}/${snapshot.usage.output}/${snapshot.usage.total}`
      : null,
    "",
  ].filter((line): line is string => line != null);

  for (const point of points) {
    lines.push(
      [
        point.label,
        point.cycle != null ? `cycle=${point.cycle}` : null,
        point.turnId ? `turn=${point.turnId}` : null,
        `input=${point.inputTokens}`,
        `output=${point.outputTokens}`,
        `total=${point.totalTokens}`,
        `messages=${point.messages}`,
        `chars=${point.chars}`,
        point.estimated ? "estimated=true" : null,
      ]
        .filter(Boolean)
        .join(" "),
    );
  }

  return truncateDebugText(lines.join("\n"), maxChars);
}

export function summarizeCurrentTextTokens(
  snapshot: ContextSnapshot | null,
  pactMessages: ComparableContextMessage[],
): CurrentTextTokenSummary | null {
  const chatMessages = snapshot?.messages ?? [];
  if (chatMessages.length > 0) {
    const totalChars = chatMessages.reduce(
      (sum, message) => sum + countProviderVisibleChars(message.content),
      0,
    );
    return {
      source: "chat text",
      messages: chatMessages.length,
      totalChars,
      totalTokens: estimateTokenCountFromChars(totalChars),
    };
  }

  if (pactMessages.length > 0) {
    const totalChars = pactMessages.reduce(
      (sum, message) => sum + message.chars,
      0,
    );
    return {
      source: "PACT text",
      messages: pactMessages.length,
      totalChars,
      totalTokens: estimateTokenCountFromChars(totalChars),
    };
  }

  const loaded = snapshot?.usage?.loaded;
  if (typeof loaded === "number" && Number.isFinite(loaded) && loaded > 0) {
    return {
      source: "loaded estimate",
      messages: 0,
      totalChars: loaded * 4,
      totalTokens: loaded,
    };
  }

  return null;
}

export function extractActualRequestMessages(value: unknown): RequestMessageTokenStat[] {
  const root = objectValue(value);
  if (!root) return [];

  const messages: RequestMessageTokenStat[] = [];
  const system = root.system ?? root.system_instruction ?? root.systemInstruction;
  if (system != null) {
    messages.push(buildRequestMessageTokenStat({
      index: -1,
      label: "system",
      source: "system",
      role: "system",
      value: system,
    }));
  }

  const requestMessages = arrayValue(root.messages);
  if (requestMessages.length > 0) {
    requestMessages.forEach((message, index) => {
      messages.push(buildRequestMessageTokenStat({
        index,
        label: `#${index}`,
        source: "messages",
        role: requestMessageRole(message),
        value: requestMessagePayload(message),
      }));
    });
    return messages;
  }

  const contents = arrayValue(root.contents);
  if (contents.length > 0) {
    contents.forEach((content, index) => {
      messages.push(buildRequestMessageTokenStat({
        index,
        label: `content ${index}`,
        source: "contents",
        role: requestMessageRole(content),
        value: requestMessagePayload(content),
      }));
    });
    return messages;
  }

  const nestedRequest = objectValue(root.request);
  const nestedContents = arrayValue(nestedRequest?.contents);
  nestedContents.forEach((content, index) => {
    messages.push(buildRequestMessageTokenStat({
      index,
      label: `content ${index}`,
      source: "contents",
      role: requestMessageRole(content),
      value: requestMessagePayload(content),
    }));
  });

  return messages;
}

export function buildRequestMessageTokenStat({
  index,
  label,
  source,
  role,
  value,
}: {
  index: number;
  label: string;
  source: RequestMessageTokenStat["source"];
  role: string;
  value: unknown;
}): RequestMessageTokenStat {
  const chars = countProviderVisibleChars(value);
  return {
    index,
    label,
    source,
    role,
    chars,
    tokens: estimateTokenCountFromChars(chars),
    parts: countRequestParts(value),
  };
}

export function normalizeRequestMessageMetrics(value: unknown): RequestMessageTokenStat[] {
  const items = arrayValue(value);
  return items
    .map((item, fallbackIndex): RequestMessageTokenStat | null => {
      const record = objectValue(item);
      if (!record) return null;
      const index = numberValue(record.index) ?? fallbackIndex;
      const source = stringValue(record.source);
      if (
        source !== "system" &&
        source !== "messages" &&
        source !== "contents"
      ) {
        return null;
      }
      const chars = numberValue(record.chars);
      const tokens = numberValue(record.tokens);
      if (chars == null && tokens == null) return null;
      const resolvedChars = chars ?? (tokens != null ? tokens * 4 : 0);
      return {
        index,
        label:
          stringValue(record.label) ??
          (source === "system" ? "system" : `#${index}`),
        source,
        role: stringValue(record.role) ?? "message",
        chars: resolvedChars,
        tokens: tokens ?? estimateTokenCountFromChars(resolvedChars),
        parts: numberValue(record.parts) ?? 1,
      };
    })
    .filter((item): item is RequestMessageTokenStat => item != null);
}

export function requestMessageRole(value: unknown): string {
  const record = objectValue(value);
  const role = record?.role ?? record?.author ?? record?.speaker;
  return typeof role === "string" && role.trim() ? role : "message";
}

export function requestMessagePayload(value: unknown): unknown {
  const record = objectValue(value);
  if (!record) return value;
  const payload: Record<string, unknown> = {};
  for (const key of [
    "content",
    "contents",
    "parts",
    "text",
    "input",
    "output",
    "tool_calls",
    "toolCalls",
    "tool_call_id",
    "name",
    "function_call",
  ]) {
    const child = record[key];
    if (child != null) payload[key] = child;
  }
  return Object.keys(payload).length > 0 ? payload : record;
}

export function countProviderVisibleChars(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return value.length;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value).length;
  }
  if (Array.isArray(value)) {
    return value.reduce((sum, child) => sum + countProviderVisibleChars(child), 0);
  }
  const record = objectValue(value);
  if (!record) return 0;

  const textLike = record.text ?? record.content ?? record.input ?? record.output;
  const parts = record.parts ?? record.content ?? record.contents;
  const toolCalls = record.tool_calls ?? record.toolCalls ?? record.function_call;
  let counted = 0;
  if (typeof textLike === "string") counted += textLike.length;
  if (Array.isArray(parts)) counted += countProviderVisibleChars(parts);
  if (toolCalls != null) counted += countProviderVisibleChars(toolCalls);
  if (counted > 0) return counted;

  try {
    return JSON.stringify(record).length;
  } catch {
    return String(record).length;
  }
}

export function countRequestParts(value: unknown): number {
  if (value == null) return 0;
  if (typeof value === "string") return value.trim() ? 1 : 0;
  if (Array.isArray(value)) return Math.max(1, value.length);
  const record = objectValue(value);
  if (!record) return 1;
  const parts = record.parts ?? record.content ?? record.contents;
  return Array.isArray(parts) ? Math.max(1, parts.length) : 1;
}

export function estimateTokenCountFromChars(chars: number): number {
  if (chars <= 0) return 0;
  return Math.max(1, Math.ceil(chars / 4));
}

export function annotateActualRequestWithTokenCounts(
  value: unknown,
  summary: RequestTokenSummary | null,
): unknown {
  if (!summary) return value;
  const root = objectValue(value);
  if (!root) return value;
  const annotated: Record<string, unknown> = {
    _lens_request_tokens_estimate: summary.totalTokens,
    _lens_request_chars: summary.totalChars,
    _lens_request_token_note: summary.note,
    _lens_request_token_source: summary.source ?? "redacted_preview",
    ...root,
  };

  const systemStat = summary.messages.find((message) => message.source === "system");
  if (systemStat) {
    annotated._lens_system_tokens_estimate = systemStat.tokens;
    annotated._lens_system_chars = systemStat.chars;
  }

  if (Array.isArray(root.messages)) {
    annotated.messages = root.messages.map((message, index) =>
      annotateRequestMessageObject(
        message,
        summary.messages.find(
          (stat) => stat.source === "messages" && stat.index === index,
        ),
      ),
    );
  }

  if (Array.isArray(root.contents)) {
    annotated.contents = root.contents.map((content, index) =>
      annotateRequestMessageObject(
        content,
        summary.messages.find(
          (stat) => stat.source === "contents" && stat.index === index,
        ),
      ),
    );
  }

  const nestedRequest = objectValue(root.request);
  if (nestedRequest && Array.isArray(nestedRequest.contents)) {
    annotated.request = {
      ...nestedRequest,
      contents: nestedRequest.contents.map((content, index) =>
        annotateRequestMessageObject(
          content,
          summary.messages.find(
            (stat) => stat.source === "contents" && stat.index === index,
          ),
        ),
      ),
    };
  }

  return annotated;
}

export function annotateRequestMessageObject(
  value: unknown,
  stat: RequestMessageTokenStat | undefined,
): unknown {
  if (!stat) return value;
  const record = objectValue(value);
  if (!record) {
    return {
      _lens_tokens_estimate: stat.tokens,
      _lens_chars: stat.chars,
      value,
    };
  }
  return {
    _lens_tokens_estimate: stat.tokens,
    _lens_chars: stat.chars,
    _lens_parts: stat.parts,
    ...record,
  };
}

export function formatDebugValue(value: unknown, _maxChars: number): string {
  if (value == null) return "";
  let text: string;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  return text;
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return formatNumber(tokens);
}

export function formatNumber(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 }).format(value);
}

export function formatByteCount(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  if (bytes >= 1_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${formatNumber(bytes)} B`;
}

export function numberValue(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function extractNormalizedPactStats(value: unknown): NormalizedPactStats | null {
  if (!value || typeof value !== "object") return null;
  const stats = (value as { stats?: unknown }).stats;
  if (!stats || typeof stats !== "object") return null;
  const record = stats as Record<string, unknown>;
  const nodeCount = numberValue(record.node_count);
  const blobCount = numberValue(record.blob_count);
  const originalBytes = numberValue(record.original_bytes);
  const normalizedBytes = numberValue(record.normalized_bytes);
  if (nodeCount == null || blobCount == null) {
    return null;
  }
  return {
    nodeCount,
    blobCount,
    originalBytes: originalBytes ?? 0,
    normalizedBytes: normalizedBytes ?? 0,
  };
}

export function formatPactDebugValue(
  debug: ContextSnapshot["context_debug"],
  maxChars: number,
): string {
  if (!debug) return "";
  if (typeof debug.pact_xml === "string" && debug.pact_xml.trim()) {
    return truncateDebugText(debug.pact_xml, maxChars);
  }
  if (debug.pact == null) return "";
  return truncateDebugText(renderPactXml(debug.pact), maxChars);
}

export function truncateDebugText(text: string, _maxChars: number): string {
  return text;
}

export function renderPactXml(value: unknown, root = true): string {
  if (!value || typeof value !== "object") return "";
  const lines: string[] = [];
  renderPactXmlNode(value as Record<string, unknown>, lines, 0, root);
  return lines.join("\n");
}

export function renderPactXmlNode(
  node: Record<string, unknown>,
  lines: string[],
  depth: number,
  root = false,
) {
  const indent = "  ".repeat(depth);
  const name = pactElementName(node, root);
  const attrs = pactAttributes(node);
  const children = orderedPactChildrenForDisplay(
    Array.isArray(node.children) ? node.children : [],
  );
  const content = typeof node.content === "string" ? node.content : "";
  const org = typeof node.org === "string" ? node.org : "";
  const truncatedChildren =
    typeof node.children_truncated === "number" ? node.children_truncated : 0;

  if (children.length === 0 && !content && !org && truncatedChildren === 0) {
    lines.push(`${indent}<${name}${attrs} />`);
    return;
  }

  lines.push(`${indent}<${name}${attrs}>`);
  if (org) {
    lines.push(`${indent}  <Org>${escapeXmlText(org)}</Org>`);
  }
  if (content) {
    for (const line of escapeXmlText(content).split("\n")) {
      lines.push(`${indent}  ${line}`);
    }
  }
  for (const child of children) {
    if (child && typeof child === "object") {
      renderPactXmlNode(child as Record<string, unknown>, lines, depth + 1);
    }
  }
  if (truncatedChildren > 0) {
    lines.push(`${indent}  <!-- ${truncatedChildren} children omitted from snapshot -->`);
  }
  lines.push(`${indent}</${name}>`);
}

export function pactElementName(node: Record<string, unknown>, root: boolean): string {
  if (root) return "ContextRoot";
  const nodeType = stringValue(node.nodeType);
  if (nodeType) return pactNameFromType(nodeType);
  const scaffold = stringValue(node.scaffold);
  if (scaffold) {
    const base = pactNameFromType(scaffold);
    return base.endsWith("Scaffold") ? base : `${base}Scaffold`;
  }
  const type = stringValue(node.type);
  if (type) return pactNameFromType(type);
  return "Component";
}

export function pactNameFromType(raw: string): string {
  const normalized = raw.replace(/^\^/, "");
  const mapped: Record<string, string> = {
    root: "ContextRoot",
    pact_root: "ContextRoot",
    Context: "ContextRoot",
    sys: "SystemHeader",
    system_header: "SystemHeader",
    seq: "ConversationHistory",
    ah: "ActiveMessage",
    message_turn: "MessageTurn",
    MessageTurn: "MessageTurn",
    message_container: "MessageContainer",
    MessageContainer: "MessageContainer",
    text: "TextContext",
    text_content: "TextContext",
    TextContent: "TextContext",
    tool_call: "ToolCall",
    ToolCall: "ToolCall",
    tool_result: "ToolResult",
    ToolResult: "ToolResult",
    overseer: "Overseer",
    overseer_section: "Section",
    overseer_field: "Field",
  };
  if (mapped[normalized]) return mapped[normalized];
  return toPascalCase(normalized);
}

export function toPascalCase(value: string): string {
  const cleaned = value
    .replace(/Component$/, "")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return "Component";
  const compact = cleaned
    .split(/\s+/)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  const safe = compact.replace(/[^A-Za-z0-9_]/g, "");
  return /^[A-Za-z_]/.test(safe) ? safe : `Component${safe}`;
}

export function pactAttributes(node: Record<string, unknown>): string {
  const attrs = pactAttributeEntries(node)
    .map(([key, value]) => `${key}="${escapeXmlAttribute(value)}"`);
  return attrs.length ? ` ${attrs.join(" ")}` : "";
}

export function pactAttributeEntries(node: Record<string, unknown>): Array<[string, string]> {
  const attrKeys = [
    "nodeType",
    "type",
    "id",
    "index",
    "parent_id",
    "coord",
    "offset",
    "relative_offset",
    "depth",
    "pact_depth",
    "message_sequence",
    "role",
    "configured",
    "enabled",
    "mounted",
    "provider",
    "model",
    "provider_string",
    "reasoning_effort",
    "root_id",
    "peer_id",
    "editable_prompt_path",
    "count",
    "kind",
    "event_id",
    "branch_id",
    "session_id",
    "run_id",
    "target_branch_id",
    "target_session_id",
    "target_run_id",
    "goal_id",
    "scaffold_id",
    "operation",
    "scaffold",
    "ttl",
    "cad",
    "cycle",
    "cycle_age",
    "message_cycle",
    "active",
    "priority",
    "key",
    "tags",
    "created_at_iso",
    "created_at_ns",
    "creation_index",
    "content_chars",
  ];
  return attrKeys
    .map((key) => {
      const value = xmlAttributeValue(node[key]);
      return value == null ? null : ([key, value] as [string, string]);
    })
    .filter((entry): entry is [string, string] => Boolean(entry));
}

export function xmlAttributeValue(value: unknown): string | null {
  if (value == null || value === "" || value === false) return null;
  let text: string;
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    text = value.map(String).join(",");
  } else if (typeof value === "object") {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  } else {
    text = String(value);
  }
  text = text.replace(/\s+/g, " ").trim();
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

export function pactNameColor(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes("system")) return "text-sky-300";
  if (lower.includes("scaffold") || lower.includes("notes")) return "text-violet-300";
  if (lower.includes("tool")) return "text-orange-300";
  if (lower.includes("message") || lower.includes("conversation")) {
    return "text-emerald-300";
  }
  if (lower.includes("text") || lower.includes("content")) return "text-teal-300";
  return "text-blue-300";
}

export function summarizePactNode(
  node: Record<string, unknown>,
  childCount: number,
  content: string,
  org: string,
  truncatedChildren: number,
): string {
  const parts: string[] = [];
  const age = stringValue(node.cycle_age);
  const ttl = stringValue(node.ttl);
  const cad = stringValue(node.cad);
  const messageCycle = stringValue(node.message_cycle);
  if (age && age !== "0") {
    parts.push(`age ${age}`);
  }
  if (ttl) {
    parts.push(`ttl ${ttl}`);
  }
  if (cad) {
    parts.push(`cad ${cad}`);
  }
  if (messageCycle && messageCycle !== "0") {
    parts.push(`m${messageCycle}`);
  }
  if (childCount > 0) {
    parts.push(`${childCount} ${childCount === 1 ? "child" : "children"}`);
  }
  if (content) {
    parts.push(`${content.length} chars`);
  }
  if (org) {
    parts.push("org");
  }
  if (truncatedChildren > 0) {
    parts.push(`+${truncatedChildren} hidden`);
  }
  return parts.join(" · ");
}

export function pactCycleTone(cycleValue: unknown): {
  border: string;
  badge: string;
  label: string | null;
} {
  const parsed =
    typeof cycleValue === "number"
      ? cycleValue
      : typeof cycleValue === "string" && cycleValue.trim()
        ? Number(cycleValue)
        : NaN;
  if (!Number.isFinite(parsed)) {
    return {
      border: "border-transparent",
      badge: "bg-secondary text-muted-foreground",
      label: null,
    };
  }
  const cycle = Math.trunc(parsed);
  const tones = [
    {
      border: "border-sky-500/40",
      badge: "bg-sky-500/15 text-sky-200",
    },
    {
      border: "border-emerald-500/40",
      badge: "bg-emerald-500/15 text-emerald-200",
    },
    {
      border: "border-amber-500/40",
      badge: "bg-amber-500/15 text-amber-200",
    },
    {
      border: "border-violet-500/40",
      badge: "bg-violet-500/15 text-violet-200",
    },
    {
      border: "border-rose-500/40",
      badge: "bg-rose-500/15 text-rose-200",
    },
  ];
  return {
    ...tones[Math.abs(cycle) % tones.length],
    label: `c${cycle}`,
  };
}

export function pactNodeKey(node: Record<string, unknown>, index: number): string {
  return (
    stringValue(node.id) ??
    `${stringValue(node.type) ?? stringValue(node.nodeType) ?? "node"}-${index}`
  );
}

export function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function stringValue(value: unknown): string | null {
  if (value == null) return null;
  return String(value);
}

export function buildDebugReport(input: {
  snapshot: ContextSnapshot | null;
  sessionId: string | null;
  inFlight: boolean;
  messages: number;
  toolCalls: number;
  pending: number;
  queuedAdds: number;
  queuedRemovals: number;
  activeProfile: string | null;
  windowMode: boolean;
}): string {
  return formatDebugValue(
    {
      captured_at: new Date().toISOString(),
      lens_runtime: {
        surface: input.windowMode ? "window" : "side_panel",
        session_id: input.sessionId,
        profile_id: input.activeProfile,
        in_flight: input.inFlight,
        messages: input.messages,
        tool_calls: input.toolCalls,
        queued_messages: input.pending,
        queued_context_adds: input.queuedAdds,
        queued_context_removals: input.queuedRemovals,
      },
      snapshot: input.snapshot,
    },
    100_000,
  );
}

export function shortSessionLabel(sessionId: string): string {
  return sessionId.length > 10 ? `${sessionId.slice(0, 10)}…` : sessionId;
}
