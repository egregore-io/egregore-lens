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
        className="lens-explorer-json-leaf"
        data-wrap={readableString ? "true" : "false"}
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
        className="lens-explorer-json-leaf"
        data-wrap="false"
        style={{ paddingLeft }}
      >
        <JsonPropertyName name={name} />
        <span className="lens-explorer-json-bracket">{openToken}{closeToken}</span>
      </div>
    );
  }

  return (
    <details className="lens-explorer-json-details" open={expandAll || root || depth < 1}>
      <summary
        className="lens-explorer-json-summary"
        style={{ paddingLeft }}
      >
        <span className="lens-explorer-json-caret">›</span>
        <JsonPropertyName name={name} />
        <span className="lens-explorer-json-bracket">{openToken}</span>
        <span className="lens-explorer-json-summary-meta">{summary}</span>
      </summary>
      <div className="lens-explorer-json-inner">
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
        className="lens-explorer-json-close"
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
      <span className="lens-explorer-json-key">"{name}"</span>
      <span className="lens-explorer-json-bracket">: </span>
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
        <pre className="lens-explorer-json-readable-str">
          {value}
        </pre>
      );
    }
    return <span className="lens-explorer-json-str">"{escapeJsonString(value)}"</span>;
  }
  if (typeof value === "number") {
    return <span className="lens-explorer-json-num">{String(value)}</span>;
  }
  if (typeof value === "boolean") {
    return <span className="lens-explorer-json-bool">{String(value)}</span>;
  }
  if (value == null) {
    return <span className="lens-explorer-json-bracket">null</span>;
  }
  return <span className="lens-explorer-json-bracket">{String(value)}</span>;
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

function escapeJsonString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}
