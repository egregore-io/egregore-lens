import { humanDisplayName } from "@/lib/humanLabels";
import type { ContextSnapshot } from "@/lib/types";
import {
  estimateTokenCountFromChars,
  numberValue,
  objectValue,
  stringValue,
} from "./values";
import type {
  ComponentProjectionStat,
  ScaffoldTokenStat,
} from "./types";

export function extractScaffoldTokenStats(
  snapshot: ContextSnapshot | null,
): ScaffoldTokenStat[] {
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
      label: humanDisplayName(scaffold.type, "Scaffold", scaffold.id),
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
