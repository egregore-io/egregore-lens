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

const PASTED_OPEN_RE = /^<pasted_content(?:\s+[^>]*)?>\s*/i;
const PASTED_CLOSE_RE = /\s*<\/pasted(?:_content)?[^>]*$/i;

const NEXUS_BATCH_OPEN_RE = /^<nexus-batch(?:\s+[^>]*)?>\s*/i;
const NEXUS_TAG_OPEN_RE = /^<nexus\s+([^>]+)>/i;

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

function parseInjectedNexusWrapper(trimmed: string): InjectedSystemNotice | null {
  const unwrapped = trimmed
    .replace(PASTED_OPEN_RE, "")
    .replace(PASTED_CLOSE_RE, "")
    .trim();

  let rest = unwrapped;
  const batchMatch = NEXUS_BATCH_OPEN_RE.exec(rest);
  if (batchMatch) {
    rest = rest.slice(batchMatch[0].length);
    // Distinguish a real <nexus-batch> transport wrapper from user prose like
    // "<nexus-batch> wrappers are showing up as me": a real batch wrapper must
    // immediately open a <nexus ...> element.
    if (!NEXUS_TAG_OPEN_RE.test(rest)) {
      return null;
    }
  } else if (!NEXUS_TAG_OPEN_RE.test(rest)) {
    return null;
  }

  const tagMatch = NEXUS_TAG_OPEN_RE.exec(rest);
  if (!tagMatch) return null;
  const attrs = tagMatch[1] ?? "";
  const from = readAttr(attrs, "from");
  const rawKind = readAttr(attrs, "kind")?.toLowerCase();
  const hasTransportAttr = Boolean(
    from || rawKind || readAttr(attrs, "id") || readAttr(attrs, "scope"),
  );
  if (!hasTransportAttr) return null;

  const sender = from || "nexus";
  const kind: "system" | "agent" = rawKind === "agent" ? "agent" : "system";
  const body = rest
    .slice(tagMatch[0].length)
    .replace(/<\/nexus>\s*/gi, "\n")
    .replace(/<\/nexus-batch>\s*/gi, "")
    .replace(/<nexus\s+[^>]+>/gi, "")
    .trim();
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

  if (trimmed.includes("<nexus")) {
    const wrapped = parseInjectedNexusWrapper(trimmed);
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
