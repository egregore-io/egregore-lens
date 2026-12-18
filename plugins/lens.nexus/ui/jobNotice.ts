/**
 * T-391: Classification and structured-JSON summarization for Nexus job
 * notifications (watchers, routines, reminders, and source notices).
 *
 * Pure helpers shared by LaneInbox (inbox list/detail) and SystemNoticeTurn
 * (compact chat notification chip) so both render identical readable one-line
 * summaries instead of raw JSON and distinguish automated jobs from people.
 */

export type JobNoticeKind = "watcher" | "routine" | "reminder" | "notice";

export type JobNoticeMeta = Readonly<{
  kind: JobNoticeKind;
  badgeLabel: "Watcher" | "Routine" | "Reminder" | "Notice";
  source: string;
  /** True when the sender looks like a Nexus routine, watcher, or reminder job. */
  isJobSource: boolean;
}>;

export type StructuredNoticeField = Readonly<{
  label: string;
  value: string;
}>;

export type StructuredNoticeSummary = Readonly<{
  summary: string;
  fields: readonly StructuredNoticeField[];
  rawJson: string;
}>;

const WATCHER_SOURCE_RE = /(?:^|[-_.])(watch|watcher|monitor|healthcheck|health-check)$|watch/i;
const REMINDER_SOURCE_RE = /remind|alarm|timer|schedule/i;
const ROUTINE_SOURCE_RE =
  /^(?:pm-notice|build-queue|auto-continue|mockup-comments|lens\.action-board)$|(?:^|[-_.])(cron|job|routine|sweep|digest|sync|notice|queue|bot|comments)$/i;

const WATCHER_BODY_RE = /^(?:build\s+box\s+alert|watcher\s+alert|watch\s+alert)\b/i;
const REMINDER_BODY_RE = /^(?:hourly|daily|weekly|scheduled)?\s*reminder\b/i;

export function classifyJobNotice(source: string, body = ""): JobNoticeMeta {
  const cleanSource = source.trim() || "system";
  const lower = cleanSource.toLowerCase();
  const trimmedBody = body.trim();

  if (lower === "nexus" || lower === "system") {
    if (REMINDER_BODY_RE.test(trimmedBody)) {
      return { kind: "reminder", badgeLabel: "Reminder", source: cleanSource, isJobSource: true };
    }
    if (WATCHER_BODY_RE.test(trimmedBody)) {
      return { kind: "watcher", badgeLabel: "Watcher", source: cleanSource, isJobSource: true };
    }
    return { kind: "notice", badgeLabel: "Notice", source: cleanSource, isJobSource: false };
  }

  if (WATCHER_SOURCE_RE.test(cleanSource) || WATCHER_BODY_RE.test(trimmedBody)) {
    return { kind: "watcher", badgeLabel: "Watcher", source: cleanSource, isJobSource: true };
  }
  if (REMINDER_SOURCE_RE.test(cleanSource) || REMINDER_BODY_RE.test(trimmedBody)) {
    return { kind: "reminder", badgeLabel: "Reminder", source: cleanSource, isJobSource: true };
  }
  if (ROUTINE_SOURCE_RE.test(cleanSource)) {
    return { kind: "routine", badgeLabel: "Routine", source: cleanSource, isJobSource: true };
  }
  return { kind: "notice", badgeLabel: "Notice", source: cleanSource, isJobSource: true };
}

/** Convert snake_case or camelCase keys to readable words. */
function humanizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function titleKey(key: string): string {
  const h = humanizeKey(key);
  return h ? h[0]!.toUpperCase() + h.slice(1) : key;
}

function truncateText(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, Math.max(1, maxLen - 1))}…` : clean;
}

const HEADLINE_KEYS = [
  "summary",
  "title",
  "headline",
  "message",
  "alert",
  "status_text",
  "statusText",
  "reason",
  "text",
] as const;

const METADATA_SKIP_KEYS = new Set([
  "schema",
  "version",
  "type",
  "kind",
  "source",
  "job",
  "timestamp",
  "generated_at",
  "generatedAt",
  "at",
  "ts",
  "ok",
]);

function extractJsonObject(body: string): { prefix: string; obj: Record<string, unknown>; rawJson: string } | null {
  const trimmed = body.trim();
  if (!trimmed) return null;

  let prefix = "";
  let candidate = trimmed;

  if (!trimmed.startsWith("{")) {
    // Support short prefix like `pm-notice: {...}` or `15m change digest\n{...}`.
    const braceIdx = trimmed.indexOf("{");
    if (braceIdx <= 0 || braceIdx > 80) return null;
    const head = trimmed.slice(0, braceIdx).trim();
    if (head.includes("\n") || !trimmed.endsWith("}")) return null;
    prefix = head.replace(/[:\-—]+$/, "").trim();
    candidate = trimmed.slice(braceIdx).trim();
  }

  if (!candidate.startsWith("{") || !candidate.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return { prefix, obj: parsed as Record<string, unknown>, rawJson: candidate };
  } catch {
    return null;
  }
}

function formatFieldValue(value: unknown): string {
  if (value === null || value === undefined) return "—";
  if (typeof value === "string") return truncateText(value, 160);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "0";
    if (value.every((v) => typeof v === "string" || typeof v === "number")) {
      const joined = value.map(String).join(", ");
      return joined.length <= 80 ? joined : `${value.length} items`;
    }
    return `${value.length} ${value.length === 1 ? "item" : "items"}`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== null && v !== undefined)
      .slice(0, 4)
      .map(([k, v]) => `${humanizeKey(k)}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`);
    return truncateText(entries.join(", "), 140) || "—";
  }
  return String(value);
}

/**
 * Parse a structured JSON notification payload into a readable one-line summary
 * plus key/value fields for the inbox detail and expanded chat chip.
 * Returns null for ordinary prose / Markdown notifications.
 */
export function summarizeStructuredNotice(
  body: string,
  maxLen = 120,
): StructuredNoticeSummary | null {
  const extracted = extractJsonObject(body);
  if (!extracted) return null;
  const { prefix, obj, rawJson } = extracted;

  let headline = "";
  for (const key of HEADLINE_KEYS) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) {
      headline = v.trim();
      break;
    }
  }

  // Flatten one nested counts/stats/changes map if present alongside top-level entries.
  const flatCounts: Array<[string, number]> = [];
  const flatArrays: Array<[string, number]> = [];
  const fields: StructuredNoticeField[] = [];

  const collectEntry = (key: string, val: unknown) => {
    if (val === null || val === undefined) return;
    if (typeof val === "number" && Number.isFinite(val)) {
      if (!METADATA_SKIP_KEYS.has(key)) flatCounts.push([key, val]);
      fields.push({ label: titleKey(key), value: String(val) });
      return;
    }
    if (Array.isArray(val)) {
      if (!METADATA_SKIP_KEYS.has(key)) flatArrays.push([key, val.length]);
      fields.push({ label: titleKey(key), value: formatFieldValue(val) });
      return;
    }
    if (typeof val === "object") {
      const nested = val as Record<string, unknown>;
      const entries = Object.entries(nested);
      if (
        entries.length > 0 &&
        entries.length <= 12 &&
        entries.every(([, nv]) => typeof nv === "number" || Array.isArray(nv) || typeof nv === "string")
      ) {
        for (const [nk, nv] of entries) {
          if (typeof nv === "number" && Number.isFinite(nv)) {
            flatCounts.push([nk, nv]);
          } else if (Array.isArray(nv)) {
            flatArrays.push([nk, nv.length]);
          }
          fields.push({ label: titleKey(nk), value: formatFieldValue(nv) });
        }
        return;
      }
    }
    fields.push({ label: titleKey(key), value: formatFieldValue(val) });
  };

  for (const [k, v] of Object.entries(obj)) {
    collectEntry(k, v);
  }

  const countParts: string[] = [];
  const allCounts = [...flatCounts, ...flatArrays];
  const nonZero = allCounts.filter(([, n]) => n > 0);
  const picked = nonZero.length > 0 ? nonZero : allCounts;
  for (const [key, count] of picked.slice(0, 4)) {
    countParts.push(`${count} ${humanizeKey(key)}`);
  }

  const summaryParts: string[] = [];
  if (headline) {
    summaryParts.push(headline);
  } else if (prefix) {
    summaryParts.push(prefix);
  }
  if (countParts.length > 0) {
    summaryParts.push(countParts.join(" · "));
  }
  if (summaryParts.length === 0) {
    const fallback = fields
      .filter((f) => !METADATA_SKIP_KEYS.has(f.label.toLowerCase()))
      .slice(0, 3)
      .map((f) => `${f.label}: ${f.value}`)
      .join(" · ");
    summaryParts.push(fallback || "Structured notice");
  }

  return {
    summary: truncateText(summaryParts.join(" — "), maxLen),
    fields,
    rawJson,
  };
}

/** Readable single-line headline for any notification body (never raw JSON). */
export function noticeHeadline(body: string, fallback: string, maxLen = 80): string {
  const structured = summarizeStructuredNotice(body, maxLen);
  if (structured) return structured.summary;
  const line = body.replace(/\s+/g, " ").trim();
  if (!line) return fallback;
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}
