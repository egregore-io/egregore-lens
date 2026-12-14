/**
 * T-1205: Classify injected Nexus system/transport session input turns that
 * must render as compact system/agent rows with their real sender rather than
 * as Owner's own user bubbles.
 *
 * Conservative by design: plain prose mentioning system names or `<nexus-batch>`
 * stays untouched as the user's own message.
 */

export const NEXUS_SYSTEM_NOTICE_KIND = "nexus_system_notice";

export type InjectedSystemNotice = {
  sender: string;
  kind: "system" | "agent";
  body: string;
  summary: string;
};

const KNOWN_SYSTEM_PREFIX =
  "stuck-watch|pm-notice|review-check-reminder|build-queue|auto-continue|script\\s+ok";

const BRACKETED_NOTICE_RE = new RegExp(
  `^\\[(${KNOWN_SYSTEM_PREFIX})\\](?:\\s*[:\\-—]?\\s*)([\\s\\S]*)$`,
  "i",
);

const COLON_NOTICE_RE = new RegExp(
  `^(${KNOWN_SYSTEM_PREFIX})\\s*:\\s*([\\s\\S]+)$`,
  "i",
);

const STANDALONE_SCRIPT_OK_RE =
  /^script\s+ok(?:\s*[—:\-]\s*([\s\S]*))?$/i;

const PASTED_OPEN_RE = /^<pasted_content(?:\s+[^>]*)?>\s*/i;
const PASTED_CLOSE_RE = /\s*<\/pasted(?:_content)?[^>]*$/i;

const NEXUS_BATCH_OPEN_RE = /^<nexus-batch(?:\s+[^>]*)?>\s*/i;
const NEXUS_TAG_OPEN_RE = /^<nexus\s+([^>]+)>/i;

function summarize(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return "";
  return firstLine.length > 140 ? `${firstLine.slice(0, 137)}…` : firstLine;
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

  return {
    sender,
    kind,
    body: body || trimmed,
    summary: summarize(body) || sender,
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
      body,
      summary: summarize(body) || sender,
    };
  }

  const colon = COLON_NOTICE_RE.exec(trimmed);
  if (colon) {
    const sender = normalizeSender(colon[1]!);
    const body = colon[2]?.trim() || trimmed;
    return {
      sender,
      kind: "system",
      body,
      summary: summarize(body) || sender,
    };
  }

  const scriptOk = STANDALONE_SCRIPT_OK_RE.exec(trimmed);
  if (scriptOk) {
    const body = scriptOk[1]?.trim() || "Script OK";
    return {
      sender: "system",
      kind: "system",
      body,
      summary: summarize(body) || "Script OK",
    };
  }

  return null;
}
