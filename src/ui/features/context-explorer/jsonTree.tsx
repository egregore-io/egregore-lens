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

function escapeJsonString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}
