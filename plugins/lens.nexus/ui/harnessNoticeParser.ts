// Harness notice grammar for agent session INPUT rows (Nexus owns it).
// Presentation only, never authority: a row folds into notice tiles only
// when its WHOLE trimmed body parses completely as one supported notice;
// anything else keeps its ordinary row.
//
//   notice   := task | agent | <system-reminder attrs?> (tasks | agent) rclose
//   tasks    := (text | task)*            at least one task
//   task     := <task-notification attrs?> (ws | child)* </task-notification>
//   child    := <name attrs?/> | <name attrs?> opaque </name>
//   agent    := LEAD-A ws ENVELOPE ws PARAGRAPH         (standalone turn)
//   reminder agent := <system-reminder attrs?> ws LEAD-B ws ENVELOPE ws
//               PARAGRAPH ws AFTER ws rclose               (mid-turn)
//   ENVELOPE := <agent-message attrs> opaque </agent-message>, exactly one
//               non-blank `from` attribute
//   rclose   := </system-reminder> | </system-reminder SAME-ATTRS>
//
// Text holds no tag-like `<` (one followed by a letter, `/`, `!` or `?`).
// LEAD-A / LEAD-B are the exact lead-in lines, PARAGRAPH and AFTER are
// matched by their stable opening and closing anchors with a length bound
// and no markup (see readAgent); curly quotes read as straight. Quoted
// attribute values may hold `>`. Closing tags carry no attributes, except
// that the system-reminder close may repeat its opener's attributes
// exactly (the harness writes `</system-reminder id="…">`). The agent's
// `from` is reported text, never a verified sender.
//
// Budgets: input over MAX_NOTICE_INPUT_CHARS is not parsed, and one parse
// may spend MAX_NOTICE_PARSE_STEPS steps (characters scanned and tags
// read). The grammar is single-pass, so a valid notice costs a few steps
// per character; exceeding either budget yields null (ordinary row).

export const MAX_NOTICE_INPUT_CHARS = 262_144;
export const MAX_NOTICE_PARSE_STEPS = 16 * MAX_NOTICE_INPUT_CHARS;

export type NoticeParseBudget = { steps: number; readonly limit: number };

export function createNoticeParseBudget(limit = MAX_NOTICE_PARSE_STEPS): NoticeParseBudget {
  return { steps: 0, limit };
}

export type NoticeChild = { name: string; attrs: string; body: string };

export type HarnessTask = {
  kind: "task";
  attrs: string;
  /** Every child in source order. */
  children: NoticeChild[];
  title: string | null;
  status: string | null;
  result: string | null;
};

export type HarnessAgentMessage = {
  kind: "agent";
  attrs: string;
  /** Reported sender id (display text only). */
  from: string;
  body: string;
};

export type HarnessNotice = {
  items: Array<HarnessTask | HarnessAgentMessage>;
  /** Wrapper attributes when the notice sits in a system reminder. */
  wrapper: { attrs: string } | null;
  /** Harness prose around the items (reminder text, lead-in, trailing). */
  context: string;
};

class BudgetExceeded extends Error {}
class NotANotice extends Error {}

const NOTICE_START =
  /^\s*(?:<(?:task-notification|system-reminder)[\s>]|Another Claude session sent a message:)/;
const TAG_LIKE = /[A-Za-z/!?]/;
const SPACE = /\s/;
const NAME_CHAR = /[A-Za-z0-9_.-]/;
const ATTR_NAME_CHAR = /[^\s"'<>=/]/;
const BARE_VALUE_CHAR = /[^\s"'<>=`]/;

type Attribute = { name: string; value: string | null };
type OpenTag = {
  name: string;
  attrs: string;
  attributes: Attribute[];
  end: number;
  selfClosing: boolean;
};

class Reader {
  constructor(
    readonly text: string,
    readonly budget: NoticeParseBudget,
  ) {}

  spend(steps: number) {
    this.budget.steps += steps;
    if (this.budget.steps > this.budget.limit) throw new BudgetExceeded();
  }

  /** `<name attrs?>` at `pos`; quoted attribute values may hold `>`. */
  open(pos: number): OpenTag | null {
    const text = this.text;
    if (text[pos] !== "<") return null;
    let index = pos + 1;
    while (index < text.length && NAME_CHAR.test(text[index]!)) index += 1;
    const name = text.slice(pos + 1, index);
    if (!name || !/^[A-Za-z_]/.test(name)) return null;
    const attrsStart = index;
    const attributes: Attribute[] = [];
    try {
      while (index < text.length) {
        const char = text[index]!;
        if (char === ">") {
          return {
            name,
            attrs: text.slice(attrsStart, index).trim(),
            attributes,
            end: index + 1,
            selfClosing: false,
          };
        }
        if (char === "/" && text[index + 1] === ">") {
          return {
            name,
            attrs: text.slice(attrsStart, index).trim(),
            attributes,
            end: index + 2,
            selfClosing: true,
          };
        }
        if (SPACE.test(char)) {
          index += 1;
          continue;
        }
        if (!SPACE.test(text[index - 1]!)) return null;
        const nameStart = index;
        while (index < text.length && ATTR_NAME_CHAR.test(text[index]!)) index += 1;
        if (index === nameStart) return null;
        const attribute: Attribute = { name: text.slice(nameStart, index), value: null };
        attributes.push(attribute);
        let next = index;
        while (next < text.length && SPACE.test(text[next]!)) next += 1;
        if (text[next] !== "=") continue;
        next += 1;
        while (next < text.length && SPACE.test(text[next]!)) next += 1;
        const quote = text[next];
        if (quote === '"' || quote === "'") {
          const close = text.indexOf(quote, next + 1);
          if (close < 0) return null;
          attribute.value = text.slice(next + 1, close);
          index = close + 1;
        } else {
          const valueStart = next;
          while (next < text.length && BARE_VALUE_CHAR.test(text[next]!)) next += 1;
          if (next === valueStart) return null;
          attribute.value = text.slice(valueStart, next);
          index = next;
        }
      }
      return null;
    } finally {
      this.spend(index - pos + 1);
    }
  }

  /** `</name>` at `pos` (whitespace before `>` allowed); with `sameAttrs`
   * the close may also repeat the opener's attributes exactly. */
  close(pos: number, name: string, sameAttrs = ""): number | null {
    const text = this.text;
    if (!text.startsWith(`</${name}`, pos)) return null;
    let index = pos + 2 + name.length;
    if (index < text.length && !SPACE.test(text[index]!) && text[index] !== ">") return null;
    while (index < text.length && SPACE.test(text[index]!)) index += 1;
    if (text[index] !== ">") {
      if (!sameAttrs || !text.startsWith(sameAttrs, index)) return null;
      index += sameAttrs.length;
      while (index < text.length && SPACE.test(text[index]!)) index += 1;
      if (text[index] !== ">") return null;
    }
    this.spend(index - pos + 1);
    return index + 1;
  }

  indexOf(needle: string, from: number): number {
    const found = this.text.indexOf(needle, from);
    this.spend((found < 0 ? this.text.length : found) - from + 1);
    return found;
  }

  skipSpace(from: number): number {
    let index = from;
    while (index < this.text.length && SPACE.test(this.text[index]!)) index += 1;
    this.spend(index - from);
    return index;
  }

  /** First tag-like `<` at or after `from` before `stop`, else `stop`. */
  nextTagLike(from: number, stop: number): number {
    for (let lt = this.indexOf("<", from); lt >= 0 && lt < stop; lt = this.indexOf("<", lt + 1)) {
      if (TAG_LIKE.test(this.text[lt + 1] ?? "")) return lt;
    }
    return stop;
  }
}

function fail(): never {
  throw new NotANotice();
}

function readTask(reader: Reader, pos: number): { task: HarnessTask; end: number } {
  const open = reader.open(pos);
  if (!open || open.selfClosing || open.name !== "task-notification") fail();
  const children: NoticeChild[] = [];
  let cursor = open.end;
  for (;;) {
    cursor = reader.skipSpace(cursor);
    if (cursor >= reader.text.length) fail();
    const close = reader.close(cursor, "task-notification");
    if (close !== null) {
      const named = (name: string) =>
        children.find((child) => child.name.toLowerCase() === name);
      const summary = named("summary");
      const status = named("status");
      const result = named("result");
      return {
        task: {
          kind: "task",
          attrs: open.attrs,
          children,
          title: summary ? decodeEntities(summary.body.trim()) || null : null,
          status: status ? decodeEntities(status.body.trim()) || null : null,
          result: result ? result.body.trim() : null,
        },
        end: close,
      };
    }
    const child = reader.open(cursor);
    if (!child) fail();
    if (child.selfClosing) {
      children.push({ name: child.name, attrs: child.attrs, body: "" });
      cursor = child.end;
      continue;
    }
    const childClose = reader.indexOf(`</${child.name}`, child.end);
    if (childClose < 0) fail();
    const childEnd = reader.close(childClose, child.name);
    if (childEnd === null) fail();
    children.push({
      name: child.name,
      attrs: child.attrs,
      body: reader.text.slice(child.end, childClose),
    });
    cursor = childEnd;
  }
}

type AgentVariant = "standalone" | "mid-turn";

const LEAD_IN: Record<AgentVariant, string> = {
  standalone: "Another Claude session sent a message:",
  "mid-turn": "Another Claude session sent a message while you were working:",
};
const PARAGRAPH_START = 'That "other Claude session" is an agent working inside this same session';
const PARAGRAPH_END = "that's permission laundering.";
const PARAGRAPH_MAX = 1_200;
const AFTER_START = "After completing your current task, decide whether/how to respond";
const AFTER_MAX = 400;

/** Curly quotes and apostrophes read as straight ones (1:1, so offsets hold). */
function straight(text: string): string {
  return text.replace(/[\u201C\u201D]/g, '"').replace(/[\u2018\u2019]/g, "'");
}

/**
 * One observed agent-message framing variant, exactly:
 *   standalone: "Another Claude session sent a message:" / envelope /
 *               paragraph
 *   mid-turn:   "Another Claude session sent a message while you were
 *               working:" / envelope / paragraph / after-sentence
 * separated by whitespace only. The envelope has exactly one non-blank
 * `from` attribute. The paragraph starts with PARAGRAPH_START and runs to
 * the first PARAGRAPH_END within PARAGRAPH_MAX characters; the
 * after-sentence starts with AFTER_START and ends at its line end within
 * AFTER_MAX characters; neither holds tag-like markup. After the last
 * part comes `stop` (standalone) or the reminder's close (mid-turn).
 */
function readAgent(
  reader: Reader,
  pos: number,
  variant: AgentVariant,
  stop: number,
): { agent: HarnessAgentMessage; context: string; end: number } | null {
  const text = reader.text;
  let cursor = reader.skipSpace(pos);
  const lineEnd = reader.indexOf("\n", cursor);
  if (lineEnd < 0 || text.slice(cursor, lineEnd).trimEnd() !== LEAD_IN[variant]) return null;
  cursor = reader.skipSpace(lineEnd + 1);
  const open = reader.open(cursor);
  if (!open || open.selfClosing || open.name !== "agent-message") return null;
  const froms = open.attributes.filter((attribute) => attribute.name === "from");
  const from = froms.length === 1 ? (froms[0]!.value ?? "").trim() : "";
  if (!from) return null;
  const closeAt = reader.indexOf("</agent-message", open.end);
  if (closeAt < 0) return null;
  const envelopeEnd = reader.close(closeAt, "agent-message");
  if (envelopeEnd === null) return null;

  const paragraphStart = reader.skipSpace(envelopeEnd);
  const window = straight(text.slice(paragraphStart, Math.min(stop, paragraphStart + PARAGRAPH_MAX)));
  reader.spend(window.length);
  const closeIndex = window.indexOf(PARAGRAPH_END);
  if (!window.startsWith(PARAGRAPH_START) || closeIndex < 0) return null;
  const paragraph = text.slice(paragraphStart, paragraphStart + closeIndex + PARAGRAPH_END.length);
  if (reader.nextTagLike(paragraphStart, paragraphStart + paragraph.length) !== paragraphStart + paragraph.length) {
    return null;
  }
  cursor = reader.skipSpace(paragraphStart + paragraph.length);
  const context = [LEAD_IN[variant], paragraph];
  if (variant === "mid-turn") {
    const sentenceEnd = Math.min(
      stop,
      (() => {
        const newline = reader.indexOf("\n", cursor);
        return newline < 0 ? text.length : newline;
      })(),
    );
    const sentence = text.slice(cursor, sentenceEnd).trimEnd();
    if (
      !straight(sentence).startsWith(AFTER_START) ||
      sentence.length > AFTER_MAX ||
      reader.nextTagLike(cursor, cursor + sentence.length) !== cursor + sentence.length
    ) {
      return null;
    }
    context.push(sentence);
    cursor = reader.skipSpace(cursor + sentence.length);
  }
  if (cursor < stop) return null;
  return {
    agent: {
      kind: "agent",
      attrs: open.attrs,
      from,
      body: text.slice(open.end, closeAt),
    },
    context: context.join("\n\n"),
    end: stop,
  };
}

function readReminder(reader: Reader, pos: number): { notice: HarnessNotice; end: number } {
  const text = reader.text;
  const open = reader.open(pos);
  if (!open || open.selfClosing || open.name !== "system-reminder") fail();
  // The mid-turn agent variant: its framing ends where the reminder's
  // close (the first tag-like "<" after the envelope) begins.
  const leadAt = reader.skipSpace(open.end);
  if (text.startsWith(LEAD_IN["mid-turn"], leadAt)) {
    const agentClose = reader.indexOf("</agent-message", leadAt);
    const envelopeEnd = agentClose < 0 ? null : reader.close(agentClose, "agent-message");
    if (envelopeEnd === null) fail();
    const closeAt = reader.nextTagLike(envelopeEnd, text.length);
    const agent = readAgent(reader, open.end, "mid-turn", closeAt);
    const end = agent ? reader.close(closeAt, "system-reminder", open.attrs) : null;
    if (!agent || end === null) fail();
    return {
      notice: { items: [agent.agent], wrapper: { attrs: open.attrs }, context: agent.context },
      end,
    };
  }
  const items: HarnessTask[] = [];
  const context: string[] = [];
  let cursor = open.end;
  for (;;) {
    const lt = reader.nextTagLike(cursor, text.length);
    if (lt >= text.length) fail();
    const piece = text.slice(cursor, lt).trim();
    if (piece) context.push(piece);
    const end = reader.close(lt, "system-reminder", open.attrs);
    if (end !== null) {
      if (items.length === 0) fail();
      return { notice: { items, wrapper: { attrs: open.attrs }, context: context.join("\n\n") }, end };
    }
    const task = readTask(reader, lt);
    items.push(task.task);
    cursor = task.end;
  }
}

/** The whole row as one supported notice, or null (ordinary row). */
export function parseHarnessNotice(
  body: string,
  budget = createNoticeParseBudget(),
): HarnessNotice | null {
  // Bounded fast path: ordinary rows are rejected by an anchored prefix test.
  if (body.length > MAX_NOTICE_INPUT_CHARS || !NOTICE_START.test(body)) return null;
  const start = body.search(/\S/);
  const stop = body.trimEnd().length;
  const reader = new Reader(body, budget);
  try {
    let parsed: { notice: HarnessNotice; end: number } | null = null;
    if (body.startsWith("<task-notification", start)) {
      const task = readTask(reader, start);
      parsed = { notice: { items: [task.task], wrapper: null, context: "" }, end: task.end };
    } else if (body.startsWith("<system-reminder", start)) {
      parsed = readReminder(reader, start);
    } else {
      const agent = readAgent(reader, start, "standalone", stop);
      if (!agent) return null;
      parsed = { notice: { items: [agent.agent], wrapper: null, context: agent.context }, end: agent.end };
    }
    return parsed.end === stop ? parsed.notice : null;
  } catch (error) {
    if (error instanceof NotANotice || error instanceof BudgetExceeded) return null;
    throw error;
  }
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}
