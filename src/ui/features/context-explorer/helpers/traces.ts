import {
  arrayValue,
  numberValue,
  objectValue,
  stringValue,
} from "./values";
import type { TransactionTraceStat } from "./types";

export function extractTransactionTraceStats(
  value: unknown,
): TransactionTraceStat[] {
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
        id:
          stringValue(record.trace_id) ??
          stringValue(record.id) ??
          `trace-${index}`,
        phase,
        transactionIndex: numberValue(record.transaction_index),
        turnId: stringValue(record.turn_id),
        requestId: stringValue(record.request_id),
        createdAt:
          stringValue(record.created_at) ?? stringValue(record.timestamp),
        hasPact: Boolean(pactRef),
        hasProviderRequest: Boolean(providerRequestRef),
        hasProviderResponse: Boolean(providerResponseRef),
        eventCount: events.length,
        mutationCount: mutations.length,
      };
    })
    .filter((item): item is TransactionTraceStat => item != null);
}

export function formatTransactionTraceText(
  traces: TransactionTraceStat[],
): string {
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
