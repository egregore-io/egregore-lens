import type { ReactNode } from "react";
import { Copy } from "lucide-react";
import type { ContextSnapshot } from "@/lib/types";
import { IconButton } from "@/ui/design/primitives";
import {
  formatNumber,
  numberValue,
  objectValue,
  stringValue,
  type ComparableContextMessage,
  type RequestTokenSummary,
  type TokenTimelinePoint,
} from "./ContextExplorerSurface.helpers";
import {
  formatTimelineMeta,
  formatTokenCount,
  normalizeComparableText,
} from "./analysis";
import { JsonValueNode } from "./jsonTree";
import { PactXmlNode } from "./pactTree";

export function DebugPane({
  title,
  subtitle,
  text,
  empty,
  copied,
  onCopy,
  renderContent,
}: {
  title: string;
  subtitle: string;
  text: string;
  empty: string;
  copied: boolean;
  onCopy: (text: string) => void;
  renderContent?: ReactNode;
}) {
  const hasText = text.trim().length > 0 && text !== "null";

  return (
    <section className="flex min-h-[520px] min-w-0 flex-col overflow-hidden rounded-lg border bg-card">
      <div className="flex min-h-12 shrink-0 items-center gap-2 border-b px-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium">{title}</h2>
          <p className="truncate text-[11px] text-muted-foreground">
            {subtitle}
          </p>
        </div>
        {hasText && (
          <IconButton
            type="button"
            title={`Copy ${title}`}
            aria-label={`Copy ${title}`}
            variant="ghost"
            size="icon-sm"
            onClick={() => onCopy(text)}
            className="flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {copied ? (
              <span className="text-[10px] text-[var(--lens-accent)]">OK</span>
            ) : (
              <Copy className="size-3.5" />
            )}
          </IconButton>
        )}
      </div>
      {hasText ? (
        (renderContent ?? (
          <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
            {text}
          </pre>
        ))
      ) : (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
          {empty}
        </div>
      )}
    </section>
  );
}

export function PactDebugContent({
  expandAll,
  value,
  fallbackText,
}: {
  expandAll: boolean;
  value: unknown;
  fallbackText: string;
}) {
  if (!value || typeof value !== "object") {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-2 font-mono text-[11px] leading-5">
      <PactXmlNode
        key={expandAll ? "expanded" : "default"}
        node={value as Record<string, unknown>}
        depth={0}
        root
        expandAll={expandAll}
      />
    </div>
  );
}

export function RequestJsonDebugContent({
  expandAll,
  value,
  fallbackText,
  tokenSummary,
}: {
  expandAll: boolean;
  value: unknown;
  fallbackText: string;
  tokenSummary: RequestTokenSummary | null;
}) {
  if (value == null) {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-2 font-mono text-[11px] leading-5">
      {tokenSummary && <RequestTokenBreakdown summary={tokenSummary} />}
      <JsonValueNode
        key={expandAll ? "expanded" : "default"}
        value={value}
        depth={0}
        root
        expandAll={expandAll}
      />
    </div>
  );
}

export function ComparisonDebugContent({
  pactMessages,
  requestMessages,
}: {
  pactMessages: ComparableContextMessage[];
  requestMessages: ComparableContextMessage[];
}) {
  const rowCount = Math.max(pactMessages.length, requestMessages.length);
  if (rowCount === 0) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        No comparable message text is available yet.
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-2 text-xs">
      <div className="grid min-w-[980px] grid-cols-2 gap-3">
        <ComparisonColumnHeader
          title="PACT Message Turns"
          count={pactMessages.length}
          subtitle="Text collected from MessageTurn nodes before provider adaptation."
        />
        <ComparisonColumnHeader
          title="Provider Request"
          count={requestMessages.length}
          subtitle="Text collected from the captured outbound request payload."
        />
        {Array.from({ length: rowCount }, (_, index) => (
          <ComparisonRow
            key={index}
            pact={pactMessages[index]}
            request={requestMessages[index]}
            index={index}
          />
        ))}
      </div>
    </div>
  );
}

function ComparisonColumnHeader({
  count,
  subtitle,
  title,
}: {
  count: number;
  subtitle: string;
  title: string;
}) {
  return (
    <div className="sticky top-0 z-10 rounded-md border border-border bg-card/95 px-3 py-2 shadow-sm">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium text-foreground">{title}</span>
        <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
          {count}
        </span>
      </div>
      <div className="mt-0.5 text-[11px] text-muted-foreground">{subtitle}</div>
    </div>
  );
}

function ComparisonRow({
  index,
  pact,
  request,
}: {
  index: number;
  pact?: ComparableContextMessage;
  request?: ComparableContextMessage;
}) {
  const pactText = normalizeComparableText(pact?.text ?? "");
  const requestText = normalizeComparableText(request?.text ?? "");
  const exact = Boolean(pactText && requestText && pactText === requestText);
  const missing = !pact || !request;
  const tone = missing
    ? "border-amber-500/30"
    : exact
      ? "border-emerald-500/30"
      : "border-border/70";

  return (
    <>
      <ComparisonMessageCard
        message={pact}
        index={index}
        side="pact"
        tone={tone}
        exact={exact}
      />
      <ComparisonMessageCard
        message={request}
        index={index}
        side="request"
        tone={tone}
        exact={exact}
      />
    </>
  );
}

function ComparisonMessageCard({
  exact,
  index,
  message,
  side,
  tone,
}: {
  exact: boolean;
  index: number;
  message?: ComparableContextMessage;
  side: "pact" | "request";
  tone: string;
}) {
  if (!message) {
    return (
      <div
        className={`min-h-28 rounded-md border ${tone} bg-card/35 p-3 text-muted-foreground`}
      >
        <div className="font-mono text-[10px] uppercase tracking-wide">
          {side} #{index}
        </div>
        <div className="mt-6 text-center text-xs">No matching message.</div>
      </div>
    );
  }

  return (
    <div className={`min-h-28 rounded-md border ${tone} bg-card/70 p-3`}>
      <div className="mb-2 flex min-w-0 items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="truncate font-medium text-foreground">
            {message.label}
            <span className="ml-2 text-muted-foreground">{message.role}</span>
          </div>
          {message.id && (
            <div className="truncate font-mono text-[10px] text-muted-foreground">
              {message.id}
            </div>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1 font-mono text-[10px] text-muted-foreground">
          <span>{formatTokenCount(message.tokens)} tok</span>
          <span>·</span>
          <span>{formatNumber(message.chars)} ch</span>
          {exact && <span className="text-emerald-400">same</span>}
        </div>
      </div>
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded border border-border/60 bg-background/60 p-2 font-mono text-[11px] leading-5 text-foreground/85">
        {message.text || "(empty)"}
      </pre>
    </div>
  );
}

function RequestTokenBreakdown({ summary }: { summary: RequestTokenSummary }) {
  return (
    <details
      className="mb-2 rounded-md border border-border/70 bg-card/80 px-2 py-1.5"
      open
    >
      <summary className="cursor-pointer list-none text-[11px] text-muted-foreground">
        <span className="text-foreground">
          {formatTokenCount(summary.totalTokens)} tokens est
        </span>
        <span className="mx-1">·</span>
        <span>{summary.messages.length} request messages</span>
        <span className="mx-1">·</span>
        <span>{formatNumber(summary.totalChars)} chars</span>
      </summary>
      <div className="mt-1.5 max-h-40 overflow-auto rounded border border-border/60 bg-background/50">
        {summary.messages.map((message) => (
          <div
            key={`${message.source}-${message.index}`}
            className="grid grid-cols-[minmax(5rem,0.9fr)_minmax(4rem,0.7fr)_minmax(5rem,0.7fr)_minmax(4rem,0.7fr)] gap-2 border-b border-border/40 px-2 py-1 last:border-b-0"
          >
            <span className="truncate text-sky-300">{message.label}</span>
            <span className="truncate text-muted-foreground">
              {message.role}
            </span>
            <span className="truncate text-amber-300">
              {formatTokenCount(message.tokens)} tok
            </span>
            <span className="truncate text-muted-foreground">
              {message.parts} {message.parts === 1 ? "part" : "parts"}
            </span>
          </div>
        ))}
      </div>
      <div className="mt-1 text-[10px] text-muted-foreground">
        {summary.note}
      </div>
    </details>
  );
}

export function TokenTimelineContent({
  fallbackText,
  points,
  usage,
}: {
  fallbackText: string;
  points: TokenTimelinePoint[];
  usage: ContextSnapshot["usage"] | null;
}) {
  if (points.length === 0) {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  const maxTokens = Math.max(1, ...points.map((point) => point.totalTokens));
  const totalInput = points.reduce((sum, point) => sum + point.inputTokens, 0);
  const totalOutput = points.reduce(
    (sum, point) => sum + point.outputTokens,
    0,
  );
  const total = totalInput + totalOutput;
  const peak = points.reduce(
    (best, point) => (point.totalTokens > best.totalTokens ? point : best),
    points[0],
  );

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-3 text-xs">
      <div className="mb-3 grid min-w-[760px] grid-cols-4 gap-2">
        <SummaryCell label="Requests" value={formatNumber(points.length)} />
        <SummaryCell
          label="Timeline tokens"
          value={`${formatTokenCount(total)} est`}
        />
        <SummaryCell
          label="Input / Output"
          value={`${formatTokenCount(totalInput)} ↑ / ${formatTokenCount(totalOutput)} ↓`}
        />
        <SummaryCell
          label="Peak request"
          value={`${peak.label} ${formatTokenCount(peak.totalTokens)}`}
        />
        <SummaryCell
          label="Session input"
          value={usage ? `${formatTokenCount(usage.input)} ↑` : "-"}
        />
        <SummaryCell
          label="Session output"
          value={usage ? `${formatTokenCount(usage.output)} ↓` : "-"}
        />
        <SummaryCell
          label="Session total"
          value={usage ? `${formatTokenCount(usage.total)} tokens` : "-"}
        />
        <SummaryCell
          label="Provider calls"
          value={
            usage?.provider_requests != null
              ? formatNumber(usage.provider_requests)
              : "-"
          }
        />
      </div>

      <div className="min-w-[760px] rounded-lg border border-border/70 bg-card/50">
        {points.map((point) => {
          const width = `${Math.max(3, Math.round((point.totalTokens / maxTokens) * 100))}%`;
          return (
            <div
              key={`${point.index}-${point.turnId ?? "turn"}-${point.capturedAt ?? "time"}`}
              className="grid grid-cols-[8rem_minmax(14rem,1fr)_9rem_8rem] items-center gap-3 border-b border-border/50 px-3 py-2 last:border-b-0"
            >
              <div className="min-w-0">
                <div className="truncate font-mono text-[11px] text-foreground">
                  {point.label}
                </div>
                <div className="truncate text-[10px] text-muted-foreground">
                  {formatTimelineMeta(point)}
                </div>
              </div>
              <div className="min-w-0">
                <div className="h-2 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-[var(--lens-accent)]"
                    style={{ width }}
                  />
                </div>
                <div className="mt-1 truncate text-[10px] text-muted-foreground">
                  {point.messages}{" "}
                  {point.messages === 1 ? "message" : "messages"}
                  <span className="mx-1">·</span>
                  {formatNumber(point.chars)} chars
                  {point.estimated && (
                    <>
                      <span className="mx-1">·</span>
                      estimated
                    </>
                  )}
                </div>
              </div>
              <div className="font-mono text-[11px]">
                <span className="text-emerald-300">
                  {formatTokenCount(point.inputTokens)} ↑
                </span>
                <span className="mx-1 text-muted-foreground">/</span>
                <span className="text-rose-300">
                  {formatTokenCount(point.outputTokens)} ↓
                </span>
              </div>
              <div className="text-right font-mono text-[11px] text-amber-200">
                {formatTokenCount(point.totalTokens)} tokens
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ProviderRequestLogContent({
  expandAll,
  value,
  fallbackText,
}: {
  expandAll: boolean;
  value: unknown[];
  fallbackText: string;
}) {
  if (value.length === 0) {
    return (
      <pre className="min-h-0 flex-1 overflow-auto p-3 font-mono text-[11px] leading-5 text-muted-foreground">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="min-h-0 flex-1 space-y-2 overflow-auto bg-background/40 p-2 text-xs">
      {value.map((request, index) => (
        <OverseerRequestCard
          key={`${index}-${expandAll ? "expanded" : "collapsed"}`}
          expandAll={expandAll}
          index={index}
          request={request}
        />
      ))}
    </div>
  );
}

function SummaryCell({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-md border bg-card px-2 py-1.5">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div className="mt-0.5 truncate font-mono text-[11px]">{value}</div>
    </div>
  );
}

function OverseerRequestCard({
  expandAll,
  index,
  request,
}: {
  expandAll: boolean;
  index: number;
  request: unknown;
}) {
  const envelope = objectValue(request);
  const payload = envelope
    ? (providerPayloadForOverseerCard(envelope) ?? request)
    : request;
  const payloadRoot = objectValue(payload);
  const messages = overseerRequestMessages(payload);
  const provider =
    stringValue(envelope?.provider) ??
    stringValue(payloadRoot?.provider) ??
    stringValue(payloadRoot?.model) ??
    "provider";
  const cycle =
    numberValue(envelope?.cycle) ??
    numberValue(envelope?.episode) ??
    numberValue(envelope?.message_cycle) ??
    numberValue(payloadRoot?.cycle) ??
    null;
  const messageLabel =
    messages.length === 1 ? "1 message" : `${messages.length} messages`;

  return (
    <details
      className="group overflow-hidden rounded-md border border-border/70 bg-card/70"
      open={expandAll}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-xs">
        <span className="inline-block w-3 text-muted-foreground transition-transform group-open:rotate-90">
          ›
        </span>
        <span className="font-medium text-foreground">Request {index + 1}</span>
        <span className="rounded bg-amber-300/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-200">
          Overseer
        </span>
        <span className="text-muted-foreground">{messageLabel}</span>
        <span className="ml-auto truncate font-mono text-[10px] text-muted-foreground">
          {cycle != null ? `cycle ${cycle} · ` : ""}
          {provider}
        </span>
      </summary>
      <div className="border-t border-border/70 p-2">
        {messages.length > 0 ? (
          <div className="space-y-2">
            {messages.map((message, messageIndex) => (
              <OverseerRequestMessage
                key={`${message.role}-${message.label}-${messageIndex}`}
                expandAll={expandAll}
                message={message}
              />
            ))}
          </div>
        ) : (
          <div className="rounded-md border border-border/60 bg-background/50 p-2 font-mono text-[11px] leading-5">
            <JsonValueNode
              value={payload}
              depth={0}
              root
              expandAll={expandAll}
            />
          </div>
        )}
        <details className="mt-2 rounded-md border border-border/60 bg-background/40">
          <summary className="cursor-pointer list-none px-2 py-1.5 font-mono text-[10px] text-muted-foreground hover:text-foreground">
            raw request
          </summary>
          <div className="border-t border-border/60 p-2 font-mono text-[11px] leading-5">
            <JsonValueNode
              value={request}
              depth={0}
              root
              expandAll={expandAll}
            />
          </div>
        </details>
      </div>
    </details>
  );
}

interface OverseerMessageView {
  label: string;
  role: string;
  text: string;
}

function OverseerRequestMessage({
  expandAll,
  message,
}: {
  expandAll: boolean;
  message: OverseerMessageView;
}) {
  const sections = splitXmlishSections(message.text);
  return (
    <details
      className="group overflow-hidden rounded-md border border-border/60 bg-background/45"
      open={expandAll}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2">
        <span className="inline-block w-3 text-muted-foreground transition-transform group-open:rotate-90">
          ›
        </span>
        <span className="font-medium text-foreground">{message.role}</span>
        <span className="font-mono text-[10px] text-muted-foreground">
          {message.label}
        </span>
        <span className="ml-auto font-mono text-[10px] text-muted-foreground">
          {message.text.length.toLocaleString()} chars
        </span>
      </summary>
      <div className="space-y-1.5 border-t border-border/60 p-2">
        {sections.length > 0 ? (
          sections.map((section, index) => (
            <XmlishSection
              key={`${section.label}-${index}`}
              expandAll={expandAll}
              section={section}
              depth={0}
            />
          ))
        ) : (
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded border border-border/50 bg-card/50 p-2 font-mono text-[11px] leading-5 text-muted-foreground">
            {message.text}
          </pre>
        )}
      </div>
    </details>
  );
}

interface XmlishSectionData {
  kind: "tag" | "text";
  label: string;
  attrs?: string;
  text: string;
}

function XmlishSection({
  depth,
  expandAll,
  section,
}: {
  depth: number;
  expandAll: boolean;
  section: XmlishSectionData;
}) {
  if (section.kind === "text") {
    return (
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded border border-border/50 bg-card/40 p-2 font-mono text-[11px] leading-5 text-muted-foreground">
        {section.text.trim()}
      </pre>
    );
  }

  const children = depth < 3 ? splitXmlishSections(section.text) : [];
  const hasChildren = children.length > 0;
  return (
    <details
      className="group overflow-hidden rounded-md border border-amber-300/20 bg-amber-300/[0.04]"
      open={expandAll}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-2 py-1.5">
        <span className="inline-block w-3 text-amber-200/70 transition-transform group-open:rotate-90">
          ›
        </span>
        <span className="font-mono text-[11px] font-medium text-amber-100">
          {section.label}
        </span>
        {section.attrs ? (
          <span className="truncate font-mono text-[10px] text-amber-100/50">
            {section.attrs.trim()}
          </span>
        ) : null}
        <span className="ml-auto font-mono text-[10px] text-muted-foreground">
          {section.text.length.toLocaleString()} chars
        </span>
      </summary>
      <div className="space-y-1.5 border-t border-amber-300/15 p-2">
        {hasChildren ? (
          children.map((child, index) => (
            <XmlishSection
              key={`${child.label}-${index}`}
              depth={depth + 1}
              expandAll={expandAll}
              section={child}
            />
          ))
        ) : (
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded border border-border/50 bg-card/50 p-2 font-mono text-[11px] leading-5 text-muted-foreground">
            {section.text.trim()}
          </pre>
        )}
      </div>
    </details>
  );
}

function overseerRequestMessages(request: unknown): OverseerMessageView[] {
  const root = objectValue(request);
  if (!root) return [];

  const messages: OverseerMessageView[] = [];
  const system =
    root.system ?? root.system_instruction ?? root.systemInstruction;
  const systemText = textFromRequestPayload(system);
  if (systemText.trim()) {
    messages.push({ label: "system", role: "system", text: systemText });
  }

  const requestMessages = arrayValueForOverseerCard(root.messages);
  if (requestMessages.length > 0) {
    requestMessages.forEach((message, index) => {
      const text = textFromRequestPayload(
        requestMessagePayloadForOverseerCard(message),
      );
      if (text.trim()) {
        messages.push({
          label: `#${index}`,
          role: requestMessageRoleForOverseerCard(message),
          text,
        });
      }
    });
    return messages;
  }

  const contents = arrayValueForOverseerCard(root.contents);
  if (contents.length > 0) {
    contents.forEach((content, index) => {
      const text = textFromRequestPayload(
        requestMessagePayloadForOverseerCard(content),
      );
      if (text.trim()) {
        messages.push({
          label: `content ${index}`,
          role: requestMessageRoleForOverseerCard(content),
          text,
        });
      }
    });
    return messages;
  }

  const nestedRequest = objectValue(root.request);
  if (nestedRequest) return overseerRequestMessages(nestedRequest);

  return messages;
}

function arrayValueForOverseerCard(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function providerPayloadForOverseerCard(
  record: Record<string, unknown>,
): unknown {
  return (
    record.request ??
    record.provider_request ??
    record.payload ??
    record.body ??
    null
  );
}

function requestMessageRoleForOverseerCard(value: unknown): string {
  const record = objectValue(value);
  return stringValue(record?.role) ?? stringValue(record?.author) ?? "message";
}

function requestMessagePayloadForOverseerCard(value: unknown): unknown {
  const record = objectValue(value);
  if (!record) return value;
  return (
    record.content ?? record.parts ?? record.message ?? record.text ?? value
  );
}

function textFromRequestPayload(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map(textFromRequestPayload).filter(Boolean).join("\n");
  }
  const record = objectValue(value);
  if (!record) return "";
  const preferred = [record.text, record.content, record.input, record.output];
  for (const candidate of preferred) {
    const text = textFromRequestPayload(candidate);
    if (text.trim()) return text;
  }
  const parts = record.parts ?? record.contents;
  const partText = textFromRequestPayload(parts);
  if (partText.trim()) return partText;
  return "";
}

function splitXmlishSections(text: string): XmlishSectionData[] {
  const source = text.trim();
  if (!source) return [];
  const tagPattern = /<([A-Za-z][\w:-]*)(\s[^>]*)?>([\s\S]*?)<\/\1>/g;
  const sections: XmlishSectionData[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tagPattern.exec(source)) !== null) {
    const [raw, tag, attrs = "", body] = match;
    const before = source.slice(lastIndex, match.index).trim();
    if (before) {
      sections.push({
        kind: "text",
        label: "text",
        text: before,
      });
    }
    sections.push({
      kind: "tag",
      label: tag,
      attrs,
      text: body,
    });
    lastIndex = match.index + raw.length;
  }
  const after = source.slice(lastIndex).trim();
  if (after) {
    sections.push({
      kind: "text",
      label: "text",
      text: after,
    });
  }
  if (sections.length === 1 && sections[0]?.kind === "text") return [];
  return sections;
}
