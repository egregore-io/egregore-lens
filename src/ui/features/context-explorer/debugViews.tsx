import type { ReactNode } from "react";
import { Copy } from "lucide-react";
import type { ContextSnapshot } from "@/lib/types";
import { IconButton } from "@/ui/design/primitives";
import { SectionHeaderCount } from "@/ui/design/patterns";
import {
  formatNumber,
  numberValue,
  objectValue,
  stringValue,
  type ComparableContextMessage,
  type RequestTokenSummary,
  type TokenTimelinePoint,
} from "./helpers";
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
    <section className="lens-explorer-pane">
      <div className="lens-explorer-pane-header">
        <div className="lens-explorer-pane-title-block">
          <h2 className="lens-explorer-pane-title">{title}</h2>
          <p className="lens-explorer-pane-subtitle">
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
            className="lens-explorer-copy-btn"
          >
            {copied ? (
              <span className="lens-explorer-copy-ok">OK</span>
            ) : (
              <Copy className="lens-explorer-glyph-sm" />
            )}
          </IconButton>
        )}
      </div>
      {hasText ? (
        (renderContent ?? (
          <pre className="lens-explorer-fallback-pre">
            {text}
          </pre>
        ))
      ) : (
        <div className="lens-explorer-empty-notice">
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
      <pre className="lens-explorer-fallback-pre">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="lens-explorer-tree-body">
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
      <pre className="lens-explorer-fallback-pre">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="lens-explorer-tree-body">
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
      <div className="lens-explorer-empty-notice">
        No comparable message text is available yet.
      </div>
    );
  }

  return (
    <div className="lens-explorer-cmp-body">
      <div className="lens-explorer-cmp-grid">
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
    <div className="lens-explorer-cmp-col-header">
      <SectionHeaderCount
        className="lens-explorer-cmp-col-title-row"
        title={title}
        titleClassName="lens-explorer-cmp-col-title"
        count={count}
        countClassName="lens-explorer-cmp-col-count"
      />
      <div className="lens-explorer-cmp-col-subtitle">{subtitle}</div>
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
  const tone = missing ? "missing" : exact ? "match" : "neutral";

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
        className="lens-explorer-cmp-card"
        data-tone={tone}
      >
        <div className="lens-explorer-cmp-index-label">
          {side} #{index}
        </div>
        <div className="lens-explorer-cmp-missing-hint">No matching message.</div>
      </div>
    );
  }

  return (
    <div className="lens-explorer-cmp-card" data-tone={tone}>
      <div className="lens-explorer-cmp-card-header">
        <div className="lens-explorer-cmp-label-block">
          <div className="lens-explorer-cmp-label u-truncate">
            {message.label}
            <span className="lens-explorer-cmp-role">{message.role}</span>
          </div>
          {message.id && (
            <div className="lens-explorer-cmp-id">
              {message.id}
            </div>
          )}
        </div>
        <div className="lens-explorer-cmp-meta">
          <span>{formatTokenCount(message.tokens)} tok</span>
          <span>·</span>
          <span>{formatNumber(message.chars)} ch</span>
          {exact && <span className="lens-explorer-cmp-exact">same</span>}
        </div>
      </div>
      <pre className="lens-explorer-cmp-pre">
        {message.text || "(empty)"}
      </pre>
    </div>
  );
}

function RequestTokenBreakdown({ summary }: { summary: RequestTokenSummary }) {
  return (
    <details className="lens-explorer-token-breakdown" open>
      <summary className="lens-explorer-token-breakdown-summary">
        <span className="lens-explorer-token-breakdown-title">
          {formatTokenCount(summary.totalTokens)} tokens est
        </span>
        <span className="lens-explorer-token-breakdown-sep">·</span>
        <span>{summary.messages.length} request messages</span>
        <span className="lens-explorer-token-breakdown-sep">·</span>
        <span>{formatNumber(summary.totalChars)} chars</span>
      </summary>
      <div className="lens-explorer-token-breakdown-scroll">
        {summary.messages.map((message) => (
          <div
            key={`${message.source}-${message.index}`}
            className="lens-explorer-token-breakdown-row"
          >
            <span className="lens-explorer-token-label-col u-truncate">{message.label}</span>
            <span className="lens-explorer-muted u-truncate">
              {message.role}
            </span>
            <span className="lens-explorer-token-tokens-col u-truncate">
              {formatTokenCount(message.tokens)} tok
            </span>
            <span className="lens-explorer-muted u-truncate">
              {message.parts} {message.parts === 1 ? "part" : "parts"}
            </span>
          </div>
        ))}
      </div>
      <div className="lens-explorer-token-breakdown-note">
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
      <pre className="lens-explorer-fallback-pre">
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
    <div className="lens-explorer-timeline-body">
      <div className="lens-explorer-timeline-summary">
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

      <div className="lens-explorer-timeline-table">
        {points.map((point) => {
          const width = `${Math.max(3, Math.round((point.totalTokens / maxTokens) * 100))}%`;
          return (
            <div
              key={`${point.index}-${point.turnId ?? "turn"}-${point.capturedAt ?? "time"}`}
              className="lens-explorer-timeline-row"
            >
              <div className="lens-explorer-timeline-label-cell">
                <div className="lens-explorer-timeline-label">
                  {point.label}
                </div>
                <div className="lens-explorer-timeline-meta">
                  {formatTimelineMeta(point)}
                </div>
              </div>
              <div className="lens-explorer-timeline-bar-cell">
                <div className="lens-explorer-timeline-bar-track">
                  <div
                    className="lens-explorer-timeline-bar-fill"
                    style={{ width }}
                  />
                </div>
                <div className="lens-explorer-timeline-bar-meta">
                  {point.messages}{" "}
                  {point.messages === 1 ? "message" : "messages"}
                  <span className="lens-explorer-timeline-sep">·</span>
                  {formatNumber(point.chars)} chars
                  {point.estimated && (
                    <>
                      <span className="lens-explorer-timeline-sep">·</span>
                      estimated
                    </>
                  )}
                </div>
              </div>
              <div className="lens-explorer-timeline-io">
                <span className="lens-explorer-timeline-input">
                  {formatTokenCount(point.inputTokens)} ↑
                </span>
                <span className="lens-explorer-timeline-io-sep">/</span>
                <span className="lens-explorer-timeline-output">
                  {formatTokenCount(point.outputTokens)} ↓
                </span>
              </div>
              <div className="lens-explorer-timeline-total">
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
      <pre className="lens-explorer-fallback-pre">
        {fallbackText}
      </pre>
    );
  }

  return (
    <div className="lens-explorer-req-log-body">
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
    <div className="lens-explorer-summary-cell">
      <div className="lens-explorer-summary-cell-label">
        {label}
      </div>
      <div className="lens-explorer-summary-cell-value">{value}</div>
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
      className="lens-explorer-req-card"
      open={expandAll}
    >
      <summary className="lens-explorer-req-card-summary">
        <span className="lens-explorer-req-card-caret">›</span>
        <span className="lens-explorer-req-card-title">Request {index + 1}</span>
        <span className="lens-explorer-req-overseer-badge">
          Overseer
        </span>
        <span className="lens-explorer-muted">{messageLabel}</span>
        <span className="lens-explorer-req-meta">
          {cycle != null ? `cycle ${cycle} · ` : ""}
          {provider}
        </span>
      </summary>
      <div className="lens-explorer-req-body">
        {messages.length > 0 ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "var(--lens-space-2)" }}>
            {messages.map((message, messageIndex) => (
              <OverseerRequestMessage
                key={`${message.role}-${message.label}-${messageIndex}`}
                expandAll={expandAll}
                message={message}
              />
            ))}
          </div>
        ) : (
          <div className="lens-explorer-req-json-fallback">
            <JsonValueNode
              value={payload}
              depth={0}
              root
              expandAll={expandAll}
            />
          </div>
        )}
        <details className="lens-explorer-req-raw">
          <summary className="lens-explorer-req-raw-summary">
            raw request
          </summary>
          <div className="lens-explorer-req-raw-content">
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
      className="lens-explorer-req-msg"
      open={expandAll}
    >
      <summary className="lens-explorer-req-msg-summary">
        <span className="lens-explorer-req-card-caret">›</span>
        <span className="lens-explorer-req-msg-role">{message.role}</span>
        <span className="lens-explorer-req-msg-label">
          {message.label}
        </span>
        <span className="lens-explorer-req-msg-chars">
          {message.text.length.toLocaleString()} chars
        </span>
      </summary>
      <div className="lens-explorer-req-msg-body">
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
          <pre className="lens-explorer-req-msg-pre">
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
      <pre className="lens-explorer-xml-text-pre">
        {section.text.trim()}
      </pre>
    );
  }

  const children = depth < 3 ? splitXmlishSections(section.text) : [];
  const hasChildren = children.length > 0;
  return (
    <details
      className="lens-explorer-xml-tag-details"
      open={expandAll}
    >
      <summary className="lens-explorer-xml-tag-summary">
        <span className="lens-explorer-xml-tag-caret">›</span>
        <span className="lens-explorer-xml-tag-name">
          {section.label}
        </span>
        {section.attrs ? (
          <span className="lens-explorer-xml-tag-attrs">
            {section.attrs.trim()}
          </span>
        ) : null}
        <span className="lens-explorer-xml-tag-chars">
          {section.text.length.toLocaleString()} chars
        </span>
      </summary>
      <div className="lens-explorer-xml-tag-body">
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
          <pre className="lens-explorer-xml-tag-leaf-pre">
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
