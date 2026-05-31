import type { ContextSnapshot } from "@/lib/types";
import {
  arrayValue,
  estimateTokenCountFromChars,
  formatNumber,
  numberValue,
  objectValue,
  stringValue,
  truncateDebugText,
  type ComparableContextMessage,
  type CurrentTextTokenSummary,
  type RequestMessageTokenStat,
  type RequestTokenSummary,
  type TokenTimelinePoint,
} from "../ContextExplorerSurface.helpers";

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
      : records.find(
          (item) =>
            numberValue(objectValue(item)?.request_index) ===
            selectedRequestIndex,
        );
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
    messageMetrics: normalizeRequestMessageMetrics(
      record.request_message_metrics,
    ),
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
  const previewChars = messages.reduce(
    (sum, message) => sum + message.chars,
    0,
  );
  const previewTokens = messages.reduce(
    (sum, message) => sum + message.tokens,
    0,
  );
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

export function providerPayloadFromRecord(
  record: Record<string, unknown>,
): unknown {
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
    point.capturedAt != null
      ? new Date(point.capturedAt).toLocaleTimeString()
      : null,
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
  const totalOutput = points.reduce(
    (sum, point) => sum + point.outputTokens,
    0,
  );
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

export function extractActualRequestMessages(
  value: unknown,
): RequestMessageTokenStat[] {
  const root = objectValue(value);
  if (!root) return [];

  const messages: RequestMessageTokenStat[] = [];
  const system =
    root.system ?? root.system_instruction ?? root.systemInstruction;
  if (system != null) {
    messages.push(
      buildRequestMessageTokenStat({
        index: -1,
        label: "system",
        source: "system",
        role: "system",
        value: system,
      }),
    );
  }

  const requestMessages = arrayValue(root.messages);
  if (requestMessages.length > 0) {
    requestMessages.forEach((message, index) => {
      messages.push(
        buildRequestMessageTokenStat({
          index,
          label: `#${index}`,
          source: "messages",
          role: requestMessageRole(message),
          value: requestMessagePayload(message),
        }),
      );
    });
    return messages;
  }

  const contents = arrayValue(root.contents);
  if (contents.length > 0) {
    contents.forEach((content, index) => {
      messages.push(
        buildRequestMessageTokenStat({
          index,
          label: `content ${index}`,
          source: "contents",
          role: requestMessageRole(content),
          value: requestMessagePayload(content),
        }),
      );
    });
    return messages;
  }

  const nestedRequest = objectValue(root.request);
  const nestedContents = arrayValue(nestedRequest?.contents);
  nestedContents.forEach((content, index) => {
    messages.push(
      buildRequestMessageTokenStat({
        index,
        label: `content ${index}`,
        source: "contents",
        role: requestMessageRole(content),
        value: requestMessagePayload(content),
      }),
    );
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

export function normalizeRequestMessageMetrics(
  value: unknown,
): RequestMessageTokenStat[] {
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
    return value.reduce(
      (sum, child) => sum + countProviderVisibleChars(child),
      0,
    );
  }
  const record = objectValue(value);
  if (!record) return 0;

  const textLike =
    record.text ?? record.content ?? record.input ?? record.output;
  const parts = record.parts ?? record.content ?? record.contents;
  const toolCalls =
    record.tool_calls ?? record.toolCalls ?? record.function_call;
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

  const systemStat = summary.messages.find(
    (message) => message.source === "system",
  );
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

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return formatNumber(tokens);
}
