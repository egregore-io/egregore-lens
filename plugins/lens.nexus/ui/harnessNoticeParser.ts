// Harness notice grammar for agent session INPUT rows (Nexus owns it).
// Presentation only, never authority: a row folds into notice tiles only
// when its WHOLE trimmed body parses completely as one supported notice;
// anything else keeps its ordinary row.
//
//   notice   := task | agent | <system-reminder attrs?> (tasks | agent) rclose
//   tasks    := (text | task)*            at least one task
//   task     := <task-notification attrs?> (ws | child)* </task-notification>
//   child    := <name attrs?/> | <name attrs?> opaque </name>
//   agent    := [lead-in line] <agent-message from=… attrs?> opaque
//               </agent-message> [plain trailing text]
//   rclose   := </system-reminder> | </system-reminder SAME-ATTRS>
//
// Text holds no tag-like `<` (one followed by a letter, `/`, `!` or `?`).
// The lead-in is one line that starts "Another Claude session sent a
// message" and ends with ":" (at most 160 more characters). Quoted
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

const AGENT_LEAD_IN = "Another Claude session sent a message";
const NOTICE_START =
  /^\s*(?:<(?:task-notification|system-reminder|agent-message)[\s>]|Another Claude session sent a message)/;
const TAG_LIKE = /[A-Za-z/!?]/;
const SPACE = /\s/;
const NAME_CHAR = /[A-Za-z0-9_.-]/;
const ATTR_NAME_CHAR = /[^\s"'<>=/]/;
const BARE_VALUE_CHAR = /[^\s"'<>=`]/;

type OpenTag = { name: string; attrs: string; end: number; selfClosing: boolean };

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
    try {
      while (index < text.length) {
        const char = text[index]!;
        if (char === ">") {
          return { name, attrs: text.slice(attrsStart, index).trim(), end: index + 1, selfClosing: false };
        }
        if (char === "/" && text[index + 1] === ">") {
          return { name, attrs: text.slice(attrsStart, index).trim(), end: index + 2, selfClosing: true };
        }
        if (SPACE.test(char)) {
          index += 1;
          continue;
        }
        if (!SPACE.test(text[index - 1]!)) return null;
        const nameStart = index;
        while (index < text.length && ATTR_NAME_CHAR.test(text[index]!)) index += 1;
        if (index === nameStart) return null;
        let next = index;
        while (next < text.length && SPACE.test(text[next]!)) next += 1;
        if (text[next] !== "=") continue;
        next += 1;
        while (next < text.length && SPACE.test(text[next]!)) next += 1;
        const quote = text[next];
        if (quote === '"' || quote === "'") {
          const close = text.indexOf(quote, next + 1);
          if (close < 0) return null;
          index = close + 1;
        } else {
          const valueStart = next;
          while (next < text.length && BARE_VALUE_CHAR.test(text[next]!)) next += 1;
          if (next === valueStart) return null;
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

/** Optional lead-in, one agent message, then (when `stop` is a number)
 * plain trailing text up to `stop`. */
function readAgent(
  reader: Reader,
  pos: number,
  stop: number | null,
): { agent: HarnessAgentMessage; leadIn: string; trailing: string; end: number } | null {
  const text = reader.text;
  let cursor = reader.skipSpace(pos);
  let leadIn = "";
  if (text.startsWith(AGENT_LEAD_IN, cursor)) {
    const lineEnd = reader.indexOf("\n", cursor);
    if (lineEnd < 0) return null;
    leadIn = text.slice(cursor, lineEnd).trimEnd();
    if (leadIn.length > AGENT_LEAD_IN.length + 160 || !leadIn.endsWith(":") || /[<>]/.test(leadIn)) {
      return null;
    }
    cursor = reader.skipSpace(lineEnd + 1);
  }
  const open = reader.open(cursor);
  if (!open || open.selfClosing || open.name !== "agent-message") return null;
  const from = /(?:^|\s)from\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+))/.exec(open.attrs);
  if (!from) return null;
  const closeAt = reader.indexOf("</agent-message", open.end);
  if (closeAt < 0) return null;
  const end = reader.close(closeAt, "agent-message");
  if (end === null) return null;
  const limit = stop ?? reader.nextTagLike(end, text.length);
  if (stop !== null && reader.nextTagLike(end, stop) !== stop) return null;
  return {
    agent: {
      kind: "agent",
      attrs: open.attrs,
      from: from[1] ?? from[2] ?? from[3] ?? "",
      body: text.slice(open.end, closeAt),
    },
    leadIn,
    trailing: text.slice(end, limit).trim(),
    end: limit,
  };
}

function readReminder(reader: Reader, pos: number): { notice: HarnessNotice; end: number } {
  const text = reader.text;
  const open = reader.open(pos);
  if (!open || open.selfClosing || open.name !== "system-reminder") fail();
  const agent = readAgent(reader, open.end, null);
  if (agent) {
    const end = reader.close(agent.end, "system-reminder", open.attrs);
    if (end === null) fail();
    return {
      notice: {
        items: [agent.agent],
        wrapper: { attrs: open.attrs },
        context: [agent.leadIn, agent.trailing].filter(Boolean).join("\n\n"),
      },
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
      const agent = readAgent(reader, start, stop);
      if (!agent) return null;
      parsed = {
        notice: {
          items: [agent.agent],
          wrapper: null,
          context: [agent.leadIn, agent.trailing].filter(Boolean).join("\n\n"),
        },
        end: agent.end,
      };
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
