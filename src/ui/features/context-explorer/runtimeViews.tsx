import { numberValue, objectValue, stringValue } from "./ContextExplorerSurface.helpers";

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
      <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        No runtime bus messages captured yet.
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-2 text-xs">
      <div className="min-w-[980px] overflow-hidden rounded-md border border-border/70">
        <div className="grid grid-cols-[76px_100px_220px_160px_120px_180px_1fr] gap-2 border-b border-border bg-card px-2 py-1.5 text-[10px] uppercase tracking-wide text-muted-foreground">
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
            className="grid grid-cols-[76px_100px_220px_160px_120px_180px_1fr] gap-2 border-b border-border/50 px-2 py-1.5 last:border-b-0"
          >
            <span className="font-mono text-yellow-200">{row.seq ?? "-"}</span>
            <span className="font-mono text-sky-200">{row.lane}</span>
            <span className="truncate font-mono text-muted-foreground">{row.kind}</span>
            <span className="truncate font-mono text-foreground">{row.title}</span>
            <span className="truncate font-mono text-[10px] text-muted-foreground">
              {row.status}
            </span>
            <span className="truncate font-mono text-[10px] text-muted-foreground">
              {row.boundary}
            </span>
            <span className="truncate text-muted-foreground">{row.summary || "-"}</span>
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
      <div className="flex flex-1 items-center justify-center px-6 text-center text-sm text-muted-foreground">
        No resolved runtime variables captured yet.
      </div>
    );
  }

  const groups = new Map<string, RuntimeVariableRow[]>();
  for (const row of rows) {
    groups.set(row.group, [...(groups.get(row.group) ?? []), row]);
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-background/40 p-3">
      <div className="grid gap-3 xl:grid-cols-2">
        {Array.from(groups.entries()).map(([group, groupRows]) => (
          <section key={group} className="min-w-0 rounded-lg border bg-card">
            <div className="border-b px-3 py-2">
              <h3 className="font-mono text-xs text-foreground">{group}</h3>
              <p className="text-[11px] text-muted-foreground">
                {groupRows.length} resolved value{groupRows.length === 1 ? "" : "s"}
              </p>
            </div>
            <div className="divide-y divide-border/70">
              {groupRows.map((row) => (
                <div
                  key={`${row.group}:${row.key}`}
                  className="grid grid-cols-[180px_minmax(0,1fr)] gap-3 px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="truncate font-mono text-[11px] text-sky-200">
                      {row.key}
                    </div>
                    <div className="truncate text-[10px] text-muted-foreground">
                      {row.source}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="break-words font-mono text-[11px] leading-5 text-foreground">
                      {formatRuntimeVariableValue(row.value)}
                    </div>
                    {row.description ? (
                      <div className="mt-1 text-[11px] leading-4 text-muted-foreground">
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
