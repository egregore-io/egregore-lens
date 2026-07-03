import { numberValue, objectValue, stringValue } from "./helpers";
import { SectionHeaderCount } from "@/ui/design/patterns";

interface RuntimeVariableRow {
  group: string;
  key: string;
  value: unknown;
  source: string;
  description?: string;
}

interface BusMessageRow {
  id: string;
  seq: number | null;
  kind: string;
  lane: string;
  source: string;
  target: string;
  boundary: string;
  title: string;
  status: string;
  summary: string;
}

export function buildBusMessageRows(rawRows: unknown): BusMessageRow[] {
  if (!Array.isArray(rawRows)) return [];
  return rawRows
    .map((raw): BusMessageRow | null => {
      const row = objectValue(raw);
      if (!row) return null;
      return {
        id: stringValue(row.id) ?? "",
        seq: numberValue(row.seq),
        kind: stringValue(row.kind) ?? "runtime.message",
        lane: stringValue(row.lane) ?? "runtime",
        source: stringValue(row.source) ?? "-",
        target: stringValue(row.target) ?? "-",
        boundary: stringValue(row.boundary) ?? "-",
        title: stringValue(row.title) ?? stringValue(row.kind) ?? "message",
        status: stringValue(row.status) ?? "-",
        summary: stringValue(row.summary) ?? "",
      };
    })
    .filter((row): row is BusMessageRow => row != null)
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

export function formatBusMessagesText(rows: BusMessageRow[]): string {
  if (rows.length === 0) return "";
  return rows
    .map((row) =>
      [
        `#${row.seq ?? "-"}`,
        row.lane,
        row.kind,
        row.title,
        row.status !== "-" ? `status=${row.status}` : "",
        row.boundary !== "-" ? `boundary=${row.boundary}` : "",
        row.summary ? `summary=${row.summary}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    )
    .join("\n");
}

export function BusMessagesContent({ rows }: { rows: BusMessageRow[] }) {
  if (rows.length === 0) {
    return (
      <div className="lens-explorer-empty-notice">
        No runtime bus messages captured yet.
      </div>
    );
  }

  return (
    <div className="lens-explorer-bus-body">
      <div className="lens-explorer-bus-table">
        <div className="lens-explorer-bus-thead">
          <span>Seq</span>
          <span>Lane</span>
          <span>Kind</span>
          <span>Title</span>
          <span>Status</span>
          <span>Boundary</span>
          <span>Summary</span>
        </div>
        {rows.map((row) => (
          <div
            key={row.id || `${row.seq}:${row.kind}`}
            className="lens-explorer-bus-row"
          >
            <span className="lens-explorer-bus-seq">{row.seq ?? "-"}</span>
            <span className="lens-explorer-bus-lane">{row.lane}</span>
            <span className="lens-explorer-code-muted u-truncate">{row.kind}</span>
            <span className="lens-explorer-code-primary u-truncate">{row.title}</span>
            <span className="lens-explorer-code-tiny-muted u-truncate">
              {row.status}
            </span>
            <span className="lens-explorer-code-tiny-muted u-truncate">
              {row.boundary}
            </span>
            <span className="lens-explorer-muted u-truncate">{row.summary || "-"}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function buildRuntimeVariableRows(
  rawValues: unknown,
  rawSources: unknown,
): RuntimeVariableRow[] {
  const values = objectValue(rawValues);
  const sources = objectValue(rawSources);
  if (!values) return [];

  const rows: RuntimeVariableRow[] = [];
  const pushRecord = (
    group: string,
    record: Record<string, unknown> | null,
    sourceFallback = "runtime",
  ) => {
    if (!record) return;
    for (const [key, value] of Object.entries(record)) {
      if (key === "model_surface" && value && typeof value === "object") continue;
      rows.push({
        group,
        key,
        value,
        source: stringValue(sources?.[group]) ?? sourceFallback,
      });
    }
  };

  pushRecord("agent", objectValue(values.agent), "agent.config");

  const auxiliaries = objectValue(objectValue(values.auxiliaries)?.auxiliaries);
  if (auxiliaries) {
    for (const [kind, rawAux] of Object.entries(auxiliaries)) {
      pushRecord(`auxiliary.${kind}`, objectValue(rawAux), "auxiliary.runtime");
    }
  }

  const scaffolds = objectValue(values.scaffolds)?.scaffolds;
  if (Array.isArray(scaffolds)) {
    for (const scaffold of scaffolds) {
      const record = objectValue(scaffold);
      const type = stringValue(record?.type) ?? stringValue(record?.name) ?? "scaffold";
      pushRecord(`scaffold.${type}`, record, "scaffold.runtime");
    }
  }

  const templateVariables = objectValue(values.overseer_template_variables);
  if (templateVariables) {
    for (const [key, raw] of Object.entries(templateVariables)) {
      const record = objectValue(raw);
      rows.push({
        group: "overseer.template",
        key,
        value: record ? record.value : raw,
        source:
          stringValue(record?.source) ??
          stringValue(sources?.overseer_template_variables) ??
          "agent.state",
        description: stringValue(record?.description) ?? "",
      });
    }
  }

  return rows;
}

export function formatRuntimeVariablesText(rows: RuntimeVariableRow[]): string {
  if (rows.length === 0) return "";
  const groups = new Map<string, RuntimeVariableRow[]>();
  for (const row of rows) {
    groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  }
  const lines: string[] = [];
  for (const [group, groupRows] of groups) {
    lines.push(`[${group}]`);
    for (const row of groupRows) {
      const description = row.description ? ` # ${row.description}` : "";
      lines.push(`${row.key} = ${formatRuntimeVariableValue(row.value)} (${row.source})${description}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

function formatRuntimeVariableValue(value: unknown): string {
  if (value == null || value === "") return "default";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function RuntimeVariablesContent({
  rows,
}: {
  rows: RuntimeVariableRow[];
}) {
  if (rows.length === 0) {
    return (
      <div className="lens-explorer-empty-notice">
        No resolved runtime variables captured yet.
      </div>
    );
  }

  const groups = new Map<string, RuntimeVariableRow[]>();
  for (const row of rows) {
    groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  }

  return (
    <div className="lens-explorer-vars-body">
      <div className="lens-explorer-vars-grid">
        {Array.from(groups.entries()).map(([group, groupRows]) => (
          <section key={group} className="lens-explorer-vars-group">
            <SectionHeaderCount
              className="lens-explorer-vars-group-header"
              title={group}
              titleAs="h3"
              titleClassName="lens-explorer-vars-group-name"
              count={`${groupRows.length} resolved value${groupRows.length === 1 ? "" : "s"}`}
              countAs="p"
              countClassName="lens-explorer-vars-group-count"
            />
            <div className="lens-explorer-vars-list">
              {groupRows.map((row) => (
                <div
                  key={`${row.group}:${row.key}`}
                  className="lens-explorer-vars-row"
                >
                  <div className="lens-explorer-vars-key-cell">
                    <div className="lens-explorer-vars-key">
                      {row.key}
                    </div>
                    <div className="lens-explorer-vars-source">
                      {row.source}
                    </div>
                  </div>
                  <div className="lens-explorer-vars-value-cell">
                    <div className="lens-explorer-vars-value">
                      {formatRuntimeVariableValue(row.value)}
                    </div>
                    {row.description ? (
                      <div className="lens-explorer-vars-description">
                        {row.description}
                      </div>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </div>
  );
}
