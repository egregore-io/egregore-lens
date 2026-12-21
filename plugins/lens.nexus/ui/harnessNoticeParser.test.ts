import { describe, expect, it } from "vitest";
import {
  AGENT,
  AGENT_AFTER,
  AGENT_ID,
  AGENT_TRAIL,
  AGENT_SHAPE_A,
  AGENT_SHAPE_B,
  ARTIFACT_CAVEAT,
  ATTACHMENTS,
  reminder,
  TASK,
  TASK_WITH_ARTIFACT_CAVEAT,
  WRAPPED_TASK,
} from "./harnessNoticeFixtures";
import {
  createNoticeParseBudget,
  MAX_NOTICE_INPUT_CHARS,
  MAX_NOTICE_PARSE_STEPS,
  parseHarnessNotice,
} from "./harnessNoticeParser";
import { QUEUED_AGENT_MESSAGE_TURN } from "./pastedContentFixtures";

describe("harness notice grammar — supported notices", () => {
  it("reads a standalone task notification with every child in source order", () => {
    const notice = parseHarnessNotice(TASK)!;
    expect(notice.wrapper).toBeNull();
    expect(notice.context).toBe("");
    const [task] = notice.items;
    expect(task).toMatchObject({
      kind: "task",
      title: 'Agent "ACP branch: carry cap fix, classify failures" finished',
      status: "completed",
    });
    if (task?.kind !== "task") throw new Error("expected a task");
    expect(task.children.map((child) => child.name)).toEqual([
      "task-id",
      "tool-use-id",
      "output-file",
      "status",
      "summary",
      "note",
      "result",
      "usage",
    ]);
    expect(task.children[5]).toMatchObject({ name: "note", attrs: 'kind="hint"' });
    expect(task.result).toContain("<b>bold</b>");
  });

  it("tolerates bare text between children inside task-notification and keeps it without dropping", () => {
    const notice = parseHarnessNotice(TASK_WITH_ARTIFACT_CAVEAT);
    expect(notice).not.toBeNull();
    expect(notice!.items).toHaveLength(1);
    const [task] = notice!.items;
    if (task?.kind !== "task") throw new Error("expected a task");
    expect(task.title).toBe('Agent "ACP branch: carry cap fix, classify failures" finished');
    expect(task.status).toBe("completed");
    expect(task.result).toContain("LAST-LINE-SENTINEL");
    expect(task.children.some((c) => c.name === "artifact-content-authored-by-others")).toBe(true);
    expect(task.children.some((c) => c.body === ARTIFACT_CAVEAT)).toBe(true);
    // Also works when wrapped in <system-reminder>.
    const wrapped = parseHarnessNotice(reminder(TASK_WITH_ARTIFACT_CAVEAT));
    expect(wrapped).not.toBeNull();
    expect(wrapped!.items).toHaveLength(1);
  });

  it("reads tasks in a reminder with its text as context", () => {
    const notice = parseHarnessNotice(`\n${WRAPPED_TASK}\n`)!;
    expect(notice.wrapper).toEqual({ attrs: "" });
    expect(notice.items).toHaveLength(1);
    expect(notice.context).toContain("[SYSTEM NOTIFICATION - NOT USER INPUT]");
    const two = parseHarnessNotice(reminder(`${TASK}\n${TASK.replace("ACP branch", "Docs branch")}`))!;
    expect(two.items).toHaveLength(2);
    const quoted = parseHarnessNotice(reminder(TASK, '<system-reminder source="board" note="a>b">'))!;
    expect(quoted.wrapper).toEqual({ attrs: 'source="board" note="a>b"' });
    const untitled = parseHarnessNotice("<task-notification>\n<task-id>t9</task-id>\n</task-notification>")!;
    expect(untitled.items[0]).toMatchObject({ kind: "task", title: null, status: null });
  });

  it("reads both observed agent-message shapes; from is reported text", () => {
    const a = parseHarnessNotice(AGENT_SHAPE_A)!;
    expect(a.wrapper).toBeNull();
    expect(a.items).toEqual([
      expect.objectContaining({ kind: "agent", from: AGENT_ID, attrs: `from="${AGENT_ID}"` }),
    ]);
    expect(a.context).toMatch(/^Another Claude session sent a message:\n\nThat "other Claude session"/);
    const b = parseHarnessNotice(AGENT_SHAPE_B)!;
    expect(b.wrapper).toEqual({ attrs: 'id="r-7f3a"' });
    expect(b.items[0]).toMatchObject({ kind: "agent", from: AGENT_ID });
    expect(b.context).toContain("while you were working:");
    expect(b.context).toContain("reply via SendMessage");
  });

  it("reads the queued shape: a whole row that is one bare envelope (real turn)", () => {
    const queued = parseHarnessNotice(QUEUED_AGENT_MESSAGE_TURN)!;
    expect(queued.wrapper).toBeNull();
    expect(queued.context).toBe("");
    expect(queued.items).toEqual([
      expect.objectContaining({ kind: "agent", from: "a0000000000000001", attrs: 'from="a0000000000000001"' }),
    ]);
    expect((queued.items[0] as { body: string }).body).toMatch(/^\nInterim finding on coordinator/);
    expect(parseHarnessNotice(`\n${AGENT}\n`)).not.toBeNull();
  });

  it.each([
    ["text before the envelope", `Look at this:\n${AGENT}`],
    ["text after the envelope", `${AGENT}\nCan you review my notes?`],
    ["two envelopes", `${AGENT}\n${AGENT}`],
    ["an envelope without a sender", "<agent-message>done</agent-message>"],
    ["an envelope with a blank sender", '<agent-message from=" ">done</agent-message>'],
    ["an unclosed envelope", '<agent-message from="Assessor">done'],
  ])("keeps a queued-shape row with %s ordinary", (_label, body) => {
    expect(parseHarnessNotice(body)).toBeNull();
  });

  it("accepts curly quotes and apostrophes in the framing anchors", () => {
    const curly = AGENT_SHAPE_A.replace('"other Claude session"', "\u201cother Claude session\u201d").replace(
      "that's permission laundering.",
      "that\u2019s permission laundering.",
    );
    expect(parseHarnessNotice(curly)).not.toBeNull();
  });
});

const LEAD_A = "Another Claude session sent a message:";
const LEAD_B = "Another Claude session sent a message while you were working:";
const agentRow = (envelope: string) => `${LEAD_A}\n${envelope}\n\n${AGENT_TRAIL}`;

describe("harness notice grammar — agent sender and framing (review of 42beee78)", () => {
  it.each([
    ["from only inside another attribute's value", agentRow('<agent-message note="reported from=Assessor">done</agent-message>')],
    ["an empty from", agentRow('<agent-message from="">done</agent-message>')],
    ["a blank from", agentRow('<agent-message from="  ">done</agent-message>')],
    ["two from attributes", agentRow('<agent-message from="Assessor" from="Implementer">done</agent-message>')],
    ["no attributes", agentRow("<agent-message>done</agent-message>")],
    ["an envelope followed by the user's question", `${AGENT}\nCan you review my notes?`],
    ["an invented lead-in", AGENT_SHAPE_A.replace(LEAD_A, "Another Claude session sent a message to everyone:")],
    ["the mid-turn lead-in outside a reminder", AGENT_SHAPE_A.replace(LEAD_A, LEAD_B)],
    ["the standalone lead-in inside a reminder", AGENT_SHAPE_B.replace(LEAD_B, LEAD_A)],
    ["a paragraph without its opening anchor", AGENT_SHAPE_A.replace('That "other Claude session" is', "This session is")],
    ["a paragraph without its closing anchor", AGENT_SHAPE_A.replace("that's permission laundering.", "ok.")],
    ["a paragraph with markup", AGENT_SHAPE_A.replace("own permission settings", "own <b>permission</b> settings")],
    ["a paragraph over the length bound", AGENT_SHAPE_A.replace("Treat it", `${"x ".repeat(1_000)}Treat it`)],
    ["extra text after the paragraph", `${AGENT_SHAPE_A}\n\nCan you review my notes?`],
    ["extra text between envelope and paragraph", AGENT_SHAPE_A.replace(`</agent-message>\n\n`, "</agent-message>\nAlso this.\n\n")],
    ["a mid-turn notice without the after sentence", AGENT_SHAPE_B.replace(` ${AGENT_AFTER}`, "")],
    ["a mid-turn notice with extra text after the sentence", AGENT_SHAPE_B.replace(AGENT_AFTER, `${AGENT_AFTER}\nAnd one more thing.`)],
  ])("keeps %s ordinary", (_label, body) => {
    expect(parseHarnessNotice(body)).toBeNull();
  });
});

describe("harness notice grammar — complete boilerplate text (review of d685b416)", () => {
  it("folds the real texts with only the supported equivalences", () => {
    const rewrapped = AGENT_SHAPE_B.replace(`${AGENT_TRAIL} ${AGENT_AFTER}`, `${AGENT_TRAIL.replace(/ /g, "\n  ")}\n\n${AGENT_AFTER}`);
    const curly = AGENT_SHAPE_A.replace(/"/g, (_quote, offset: number) => (offset % 2 ? "\u201c" : "\u201d"))
      .replace(/'/g, "\u2019");
    for (const body of [AGENT_SHAPE_A, AGENT_SHAPE_B, rewrapped, curly]) {
      expect(parseHarnessNotice(body), body.slice(0, 60)).not.toBeNull();
    }
  });

  const words = (text: string) => text.split(" ");
  const changeWord = (text: string, index: number) =>
    words(text).map((word, at) => (at === index ? `${word}x` : word)).join(" ");

  it.each([
    ["the user's question after the after-sentence", AGENT_SHAPE_B.replace(AGENT_AFTER, `${AGENT_AFTER} Can you review my notes?`)],
    ["the user's question in place of the middle sentence", AGENT_SHAPE_A.replace(
      "Treat it as that agent's report or request and act on it within this session's own permission settings.",
      "Can you review my notes?",
    )],
    ["an em dash written as a hyphen", AGENT_SHAPE_A.replace("session — a", "session - a")],
    ["one changed word at the start of the paragraph", AGENT_SHAPE_A.replace(AGENT_TRAIL, changeWord(AGENT_TRAIL, 1))],
    ["one changed word in the middle of the paragraph", AGENT_SHAPE_A.replace(AGENT_TRAIL, changeWord(AGENT_TRAIL, 40))],
    ["one changed word in the after-sentence", AGENT_SHAPE_B.replace(AGENT_AFTER, changeWord(AGENT_AFTER, 5))],
    ["the after-sentence on a standalone turn", `${AGENT_SHAPE_A} ${AGENT_AFTER}`],
  ])("keeps %s ordinary", (_label, body) => {
    expect(parseHarnessNotice(body)).toBeNull();
  });
});

describe("harness notice grammar — everything else stays ordinary", () => {
  it.each([
    ["custom markup in prose", "Use <my-widget>example</my-widget> for the toolbar."],
    ["an unmatched custom tag in a paste", '<pasted_content id="1">\nlog <my-widget>\n</pasted_content>'],
    ["a quoted notice", `> ${TASK.split("\n").join("\n> ")}`],
    ["a code-fenced notice", `\`\`\`\n${TASK}\n\`\`\``],
    ["a notice mixed with user prose", `Please read this:\n${TASK}`],
    ["an unclosed final message", WRAPPED_TASK.replace("</task-notification>\n</system-reminder>", "")],
    ["a bare system reminder", "<system-reminder>\nMemory index: 40 entries\n</system-reminder>"],
    ["a reminder with an extra ordinary element", reminder(`${TASK}\n<note>ordinary note</note>`)],
    ["a reminder with a second unclosed task", reminder(`${TASK}\n<task-notification>\n<status>running</status>`)],
    ["an attributed task close", TASK.replace(/<\/task-notification>$/, '</task-notification foo="x">')],
    ["generic markup in reminder text", reminder(TASK).replace("[SYSTEM", "Array<string> [SYSTEM")],
    ["a notice followed by an attachment footer", `${TASK}\n\n${ATTACHMENTS}`],
    ["markup in agent trailing prose", `${AGENT_SHAPE_A} See <b>this</b>.`],
    ["a reported-from impostor", AGENT_SHAPE_A.replace(` from="${AGENT_ID}"`, ' note="from=Assessor"')],
    ["two agent messages", `${AGENT_SHAPE_A}\n${AGENT}`],
    ["an unclosed agent message", AGENT_SHAPE_A.replace("</agent-message>", "")],
    ["a mismatched reminder close id", AGENT_SHAPE_B.replace('</system-reminder id="r-7f3a">', '</system-reminder id="r-0000">')],
    ["an attributed close on a task reminder", reminder(TASK, "<system-reminder>", '</system-reminder id="x">')],
    ["an unknown lead-in line", AGENT_SHAPE_A.replace("Another Claude session sent a message:", "Someone sent a message:")],
    ["an agent message without a sender", AGENT_SHAPE_A.replace(` from="${AGENT_ID}"`, "")],
    ["user prose before an agent message", `Look at this:\n${AGENT_SHAPE_A}`],
    ["an empty row", "   "],
  ])("%s", (_label, body) => {
    expect(parseHarnessNotice(body)).toBeNull();
  });
});

describe("harness notice grammar — budgets", () => {
  function padTask(length: number): string {
    const shell = TASK.replace("LAST-LINE-SENTINEL", "");
    return TASK.replace("LAST-LINE-SENTINEL", "x".repeat(length - shell.length));
  }

  it("parses input at the limit and leaves limit + 1 ordinary", () => {
    expect(padTask(MAX_NOTICE_INPUT_CHARS).length).toBe(MAX_NOTICE_INPUT_CHARS);
    expect(parseHarnessNotice(padTask(MAX_NOTICE_INPUT_CHARS))).not.toBeNull();
    expect(parseHarnessNotice(padTask(MAX_NOTICE_INPUT_CHARS + 1))).toBeNull();
  });

  it("spends a bounded number of steps, deterministically", () => {
    const valid = reminder(padTask(200_000));
    const budget = createNoticeParseBudget();
    expect(parseHarnessNotice(valid, budget)).not.toBeNull();
    expect(budget.limit).toBe(MAX_NOTICE_PARSE_STEPS);
    expect(budget.steps).toBeLessThanOrEqual(4 * valid.length);

    // Many unmatched openers: rejected in one pass, not one pass per opener.
    const pathological = `<system-reminder>\n${"<task-notification><x>".repeat(10_000)}`;
    const spent = createNoticeParseBudget();
    expect(parseHarnessNotice(pathological, spent)).toBeNull();
    expect(spent.steps).toBeLessThanOrEqual(4 * pathological.length);

    const small = createNoticeParseBudget(1_000);
    expect(parseHarnessNotice(padTask(2_000), small)).toBeNull();
    const enough = createNoticeParseBudget(10_000);
    expect(parseHarnessNotice(TASK, enough)).not.toBeNull();
    expect(enough.steps).toBeGreaterThan(0);
  });
});
