/**
 * Classify injected Nexus system/transport session input turns that
 * must render as compact system/agent rows with their real sender rather than
 * as Operator's own user bubbles.
 *
 * Conservative by design: plain prose mentioning system names or `<nexus-batch>`
 * stays untouched as the user's own message.
 */

import { classifyJobNotice, noticeHeadline, type JobNoticeKind } from "./jobNotice";

export const NEXUS_SYSTEM_NOTICE_KIND = "nexus_system_notice";

export type InjectedSystemNotice = {
  sender: string;
  kind: "system" | "agent";
  jobKind: JobNoticeKind | "agent";
  body: string;
  summary: string;
};

export type RowOriginMarks = {
  turnOrigin?: string | null;
  isMeta?: boolean | null;
  wakeupSource?: string | null;
};

const HUMAN_TURN_ORIGINS = new Set(["prompt", "user", "human", "operator", "typed"]);
const REMINDER_ORIGIN_RE = /(?:schedule|scheduled|cron|remind|reminder|loop|timer|wakeup)/i;

export function hasRecordedOperatorOrigin(row: RowOriginMarks & { clientMessageId?: string | null }): boolean {
  if (hasNonOperatorOriginMarks(row) || row.clientMessageId?.startsWith("bus:")) return false;
  return row.clientMessageId?.startsWith("lens:nexus:") === true ||
    HUMAN_TURN_ORIGINS.has(row.turnOrigin?.trim().toLowerCase() ?? "");
}

export function hasNonOperatorOriginMarks(marks?: RowOriginMarks | null): boolean {
  if (!marks) return false;
  if (marks.isMeta === true) return true;
  if (typeof marks.wakeupSource === "string" && marks.wakeupSource.trim().length > 0) {
    return true;
  }
  if (typeof marks.turnOrigin === "string") {
    const normalized = marks.turnOrigin.trim().toLowerCase();
    if (normalized.length > 0 && !HUMAN_TURN_ORIGINS.has(normalized)) {
      return true;
    }
  }
  return false;
}

function parseNoticeJobKind(value: unknown): InjectedSystemNotice["jobKind"] | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "agent" ||
    normalized === "watcher" ||
    normalized === "routine" ||
    normalized === "reminder" ||
    normalized === "notice"
  ) {
    return normalized;
  }
  return null;
}

/** Build an attributed system notice from row metadata when the row body is
 * plain prose rather than a self-identifying XML or prefix format. */
export function resolveSystemNoticeFromMetadata(
  raw: string,
  metadata?: Record<string, unknown>,
): InjectedSystemNotice | null {
  if (!metadata) return null;
  const metaSender =
    typeof metadata.systemNoticeSender === "string"
      ? metadata.systemNoticeSender.trim()
      : "";
  const metaKind: "system" | "agent" | null =
    metadata.systemNoticeKind === "agent"
      ? "agent"
      : metadata.systemNoticeKind === "system"
        ? "system"
        : null;
  const metaJobKind = parseNoticeJobKind(metadata.systemNoticeJobKind);
  const wakeupSource =
    typeof metadata.wakeupSource === "string" ? metadata.wakeupSource.trim() : "";
  const turnOrigin =
    typeof metadata.turnOrigin === "string" ? metadata.turnOrigin.trim() : "";
  const isMeta = metadata.isMeta === true;

  if (!metaSender && !metaJobKind) {
    return classifyMarkedSystemRow(raw, {
      wakeupSource: wakeupSource || null,
      turnOrigin: turnOrigin || null,
      isMeta,
    });
  }

  const trimmed = raw.trim();
  const isReminder =
    wakeupSource.length > 0 ||
    (turnOrigin.length > 0 && REMINDER_ORIGIN_RE.test(turnOrigin));
  const sender =
    metaSender ||
    (isReminder
      ? "scheduled reminder"
      : turnOrigin && turnOrigin.toLowerCase() !== "by_itself"
        ? turnOrigin
        : "system");
  const jobKind: InjectedSystemNotice["jobKind"] =
    metaJobKind ??
    (metaKind === "agent"
      ? "agent"
      : isReminder
        ? "reminder"
        : metaSender
          ? classifyJobNotice(metaSender, trimmed).kind
          : "notice");
  const kind: "system" | "agent" =
    metaKind ?? (jobKind === "agent" ? "agent" : "system");
  const body = trimmed || raw;
  return {
    sender,
    kind,
    jobKind,
    body,
    summary: summarize(body, sender),
  };
}

export function classifyMarkedSystemRow(
  raw: string,
  marks?: RowOriginMarks | null,
): InjectedSystemNotice | null {
  if (!hasNonOperatorOriginMarks(marks)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = parseInjectedSystemNotice(trimmed);
  if (parsed) return parsed;

  const wakeup = typeof marks?.wakeupSource === "string" ? marks.wakeupSource.trim() : "";
  const origin = typeof marks?.turnOrigin === "string" ? marks.turnOrigin.trim() : "";
  const isReminder =
    (wakeup.length > 0 && REMINDER_ORIGIN_RE.test(wakeup)) ||
    (origin.length > 0 && REMINDER_ORIGIN_RE.test(origin)) ||
    wakeup.length > 0;
  const sender = isReminder
    ? "scheduled reminder"
    : origin && origin.toLowerCase() !== "by_itself"
      ? origin
      : "system";
  const jobKind: JobNoticeKind = isReminder ? "reminder" : "notice";
  return {
    sender,
    kind: "system",
    jobKind,
    body: trimmed,
    summary: summarize(trimmed, sender),
  };
}

const KNOWN_SYSTEM_PREFIX =
  "stuck-watch|pm-notice|review-check-reminder|build-queue|auto-continue|mockup-comments|lens\\.action-board|script\\s+ok";

const GENERIC_JOB_SENDER =
  "[a-z0-9][a-z0-9._-]{0,48}(?:-(?:watch|watcher|reminder|notice|cron|routine|monitor|queue|comments|alert))";

const ANY_JOB_PREFIX = `${KNOWN_SYSTEM_PREFIX}|${GENERIC_JOB_SENDER}`;

const BRACKETED_NOTICE_RE = new RegExp(
  `^\\[(${ANY_JOB_PREFIX})\\](?:\\s*[:\\-—]?\\s*)([\\s\\S]*)$`,
  "i",
);

const COLON_NOTICE_RE = new RegExp(
  `^(${ANY_JOB_PREFIX})\\s*:\\s*([\\s\\S]+)$`,
  "i",
);

const PAREN_ALERT_RE = new RegExp(
  `^[A-Za-z][A-Za-z0-9 _-]{1,48}\\s*\\((${ANY_JOB_PREFIX})\\)\\s*:\\s*([\\s\\S]+)$`,
  "i",
);

const REMINDER_HEADER_RE =
  /^(?:hourly|daily|weekly|scheduled)?\s*reminder\s*\(([^)\n]{1,64})\)\s*:\s*([\s\S]+)$/i;

const STANDALONE_SCRIPT_OK_RE =
  /^script\s+ok(?:\s*[—:\-]\s*([\s\S]*))?$/i;

const LEADING_IMAGE_MARKERS_RE =
  /^(?:[ ]{0,3}\[Image #\d+\](?:[ \t]+\[Image #\d+\])*[ \t]*\r?\n(?:[ \t]*\r?\n)*)+/i;

const PASTED_OPEN_LINE_RE = /^<pasted_content(?:\s+[^>]*)?>[ \t]*(?:\r?\n(?:[ \t]*\r?\n)*)?/i;
const PASTED_CLOSE_RE = /\s*<\/pasted(?:_content)?[^>]*$/i;

const NEXUS_BATCH_OPEN_RE = /^<nexus-batch(?![\w-])(\s+[^>]*)?>/i;
const NEXUS_BATCH_CLOSE_RE = /^<\/nexus-batch>/i;
const NEXUS_COMPLETE_BLOCK_RE =
  /^<nexus(?![\w-])\s+([^>]*)>(\s*\{(?:[^"<]|"(?:[^"\\]|\\.)*")*?\}\s*|[\s\S]*?)<\/nexus>/i;
const NEXUS_TAG_OPEN_RE = /^<nexus(?![\w-])\s+([^>]+)>/i;
const NEXUS_TAG_TRUNCATED_RE = /^<nexus(?:\s+([^>]*))?$/i;
const PARTIAL_OPEN_TAG_RE = /^<[a-z-]*$/i;

function summarize(text: string, fallback: string): string {
  return noticeHeadline(text, fallback, 140);
}

function normalizeSender(raw: string): string {
  const lower = raw.trim().toLowerCase().replace(/\s+/g, " ");
  return lower === "script ok" ? "system" : lower;
}

function readAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*"([^"]*)"`, "i");
  const m = re.exec(attrs);
  const val = m?.[1]?.trim();
  return val ? val : null;
}

function hasBatchTransportAttrs(attrs: string): boolean {
  if (readAttr(attrs, "receiver")) return true;
  const total = readAttr(attrs, "total");
  const dms = readAttr(attrs, "dms");
  const thread = readAttr(attrs, "thread");
  return Boolean(
    (total && /^\d+$/.test(total)) ||
      (dms && /^\d+$/.test(dms)) ||
      (thread && /^\d+$/.test(thread)),
  );
}

function skipWs(text: string, at: number): number {
  while (at < text.length && /\s/.test(text[at]!)) at += 1;
  return at;
}

function stripLeadingMarkersAndCheckIndent(text: string): string | null {
  // Reject Markdown indented code blocks (4+ leading spaces or a tab),
  // matching laneInbox.ts envelope rules.
  const lead = /^(?:[ \t]*\r?\n)*([ \t]*)/.exec(text)!;
  if (lead[1]!.includes("\t") || lead[1]!.length >= 4) return null;
  let rest = text.slice(lead[0].length);
  const img = LEADING_IMAGE_MARKERS_RE.exec(rest);
  if (img) {
    rest = rest.slice(img[0].length);
    const afterImgLead = /^([ \t]*)/.exec(rest)!;
    if (afterImgLead[1]!.includes("\t") || afterImgLead[1]!.length >= 4) return null;
    rest = rest.slice(afterImgLead[0].length);
  }
  return rest;
}

function parseInjectedNexusWrapper(raw: string): InjectedSystemNotice | null {
  const initial = stripLeadingMarkersAndCheckIndent(raw);
  if (initial === null) return null;

  let rest = initial;
  const pastedOpen = PASTED_OPEN_LINE_RE.exec(rest);
  if (pastedOpen) {
    rest = rest.slice(pastedOpen[0].length).replace(PASTED_CLOSE_RE, "");
    const inner = stripLeadingMarkersAndCheckIndent(rest);
    if (inner === null) return null;
    rest = inner;
  }

  let cursor = 0;
  let sawEnvelope = false;
  let firstAttrs: string | null = null;
  let firstInBatch = false;
  let firstBatchAttrs = "";
  let hasCompleteBlock = false;
  let truncated = false;
  const bodies: string[] = [];

  while (cursor < rest.length) {
    cursor = skipWs(rest, cursor);
    if (cursor >= rest.length) break;

    const slice = rest.slice(cursor);
    const batchMatch = NEXUS_BATCH_OPEN_RE.exec(slice);
    if (batchMatch) {
      sawEnvelope = true;
      const batchAttrs = batchMatch[1] ?? "";
      if (firstAttrs === null && !firstInBatch) {
        firstInBatch = true;
        firstBatchAttrs = batchAttrs;
      }
      cursor += batchMatch[0].length;

      let closed = false;
      for (;;) {
        cursor = skipWs(rest, cursor);
        if (cursor >= rest.length) {
          truncated = true;
          break;
        }
        const innerSlice = rest.slice(cursor);
        if (NEXUS_BATCH_CLOSE_RE.test(innerSlice)) {
          cursor += "</nexus-batch>".length;
          closed = true;
          break;
        }
        const blockMatch = NEXUS_COMPLETE_BLOCK_RE.exec(innerSlice);
        if (blockMatch) {
          if (firstAttrs === null) {
            firstAttrs = blockMatch[1] ?? "";
            firstInBatch = true;
            firstBatchAttrs = batchAttrs;
          }
          bodies.push((blockMatch[2] ?? "").trim());
          hasCompleteBlock = true;
          cursor += blockMatch[0].length;
          continue;
        }
        // Truncated inner <nexus ...> whose closing </nexus> was cut off.
        const openTagMatch = NEXUS_TAG_OPEN_RE.exec(innerSlice);
        if (openTagMatch) {
          if (firstAttrs === null) {
            firstAttrs = openTagMatch[1] ?? "";
            firstInBatch = true;
            firstBatchAttrs = batchAttrs;
          }
          bodies.push(innerSlice.slice(openTagMatch[0].length).trim());
          hasCompleteBlock = true;
          truncated = true;
          cursor = rest.length;
          break;
        }
        // Cut-off opening tag (<nexus ... without '>', or partial '<...').
        if (
          hasBatchTransportAttrs(batchAttrs) &&
          (NEXUS_TAG_TRUNCATED_RE.test(innerSlice) || PARTIAL_OPEN_TAG_RE.test(innerSlice))
        ) {
          const truncMatch = NEXUS_TAG_TRUNCATED_RE.exec(innerSlice);
          if (firstAttrs === null) {
            firstAttrs = truncMatch?.[1] ?? "";
            firstInBatch = true;
            firstBatchAttrs = batchAttrs;
          }
          truncated = true;
          cursor = rest.length;
          break;
        }
        // Prose or unexpected content inside <nexus-batch>.
        return null;
      }

      if (!closed && truncated) break;
      continue;
    }

    const blockMatch = NEXUS_COMPLETE_BLOCK_RE.exec(slice);
    if (blockMatch) {
      sawEnvelope = true;
      if (firstAttrs === null) {
        firstAttrs = blockMatch[1] ?? "";
      }
      bodies.push((blockMatch[2] ?? "").trim());
      hasCompleteBlock = true;
      cursor += blockMatch[0].length;
      continue;
    }

    // Complete envelope followed by trailing prose on the same line or outside
    // the envelope (or text that does not start with an envelope) is NOT a
    // notice — matches laneInbox.ts.
    return null;
  }

  if (!sawEnvelope) return null;

  const trimmed = raw.trim();

  // Truncated <nexus-batch> with transport attrs cut off before a message body.
  if (truncated && !hasCompleteBlock) {
    if (!firstInBatch || !hasBatchTransportAttrs(firstBatchAttrs)) return null;
    const attrs = firstAttrs ?? "";
    const sender = readAttr(attrs, "from") || "nexus";
    const rawKind = readAttr(attrs, "kind")?.toLowerCase();
    const kind: "system" | "agent" = rawKind === "agent" ? "agent" : "system";
    const jobKind = kind === "agent" ? "agent" : classifyJobNotice(sender, "").kind;
    return {
      sender,
      kind,
      jobKind,
      body: trimmed,
      summary: "Incomplete message batch",
    };
  }

  const attrs = firstAttrs ?? "";
  const from = readAttr(attrs, "from");
  const rawKind = readAttr(attrs, "kind")?.toLowerCase();
  const hasTransportAttr = Boolean(
    from ||
      rawKind ||
      readAttr(attrs, "id") ||
      readAttr(attrs, "scope") ||
      (firstInBatch && hasBatchTransportAttrs(firstBatchAttrs)),
  );
  if (!hasTransportAttr) return null;

  const sender = from || "nexus";
  const kind: "system" | "agent" = rawKind === "agent" ? "agent" : "system";
  const body = bodies.filter(Boolean).join("\n").trim();
  const effectiveBody = body || trimmed;
  const jobKind = kind === "agent" ? "agent" : classifyJobNotice(sender, effectiveBody).kind;

  return {
    sender,
    kind,
    jobKind,
    body: effectiveBody,
    summary: summarize(effectiveBody, sender),
  };
}

export function parseInjectedSystemNotice(raw: string): InjectedSystemNotice | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (raw.includes("<nexus")) {
    const wrapped = parseInjectedNexusWrapper(raw);
    if (wrapped) return wrapped;
  }

  const bracketed = BRACKETED_NOTICE_RE.exec(trimmed);
  if (bracketed) {
    const sender = normalizeSender(bracketed[1]!);
    const body = bracketed[2]?.trim() || trimmed;
    return {
      sender,
      kind: "system",
      jobKind: classifyJobNotice(sender, body).kind,
      body,
      summary: summarize(body, sender),
    };
  }

  const colon = COLON_NOTICE_RE.exec(trimmed);
  if (colon) {
    const sender = normalizeSender(colon[1]!);
    const body = colon[2]?.trim() || trimmed;
    return {
      sender,
      kind: "system",
      jobKind: classifyJobNotice(sender, body).kind,
      body,
      summary: summarize(body, sender),
    };
  }

  const parenAlert = PAREN_ALERT_RE.exec(trimmed);
  if (parenAlert) {
    const sender = normalizeSender(parenAlert[1]!);
    const body = parenAlert[2]?.trim() || trimmed;
    return {
      sender,
      kind: "system",
      jobKind: classifyJobNotice(sender, trimmed).kind,
      body,
      summary: summarize(body, sender),
    };
  }

  const reminderHeader = REMINDER_HEADER_RE.exec(trimmed);
  if (reminderHeader) {
    const body = reminderHeader[2]?.trim() || trimmed;
    return {
      sender: "reminder",
      kind: "system",
      jobKind: "reminder",
      body,
      summary: summarize(body, "reminder"),
    };
  }

  const scriptOk = STANDALONE_SCRIPT_OK_RE.exec(trimmed);
  if (scriptOk) {
    const body = scriptOk[1]?.trim() || "Script OK";
    return {
      sender: "system",
      kind: "system",
      jobKind: "notice",
      body,
      summary: summarize(body, "Script OK"),
    };
  }

  return null;
}
