import FOUR from "@/testing/fixtures/askUser/widget-questions.json";
import { describe, expect, it } from "vitest";
import cases from "@/testing/fixtures/askUser/ask-user-cases.json";
import {
  AskUserInputError,
  collectAnswers,
  formatAnswersMessage,
  formatDeclineMessage,
  formatQuestionThreadMessage,
  initialQuestionDraft,
  isAskUserToolName,
  isReplyToQuestionToolName,
  parseAskUserMarker,
  readAskUserToolCall,
  readAskUserTranscriptSet,
  validateAskUserInput,
  validateReplyToQuestionInput,
  type AskUserSet,
} from "./askUserModel";


function pendingResult(setId = "ask_0123456789ab", ids = ["widgets", "edit", "tabs", "layouts"]) {
  return JSON.stringify({ status: "pending", set_id: setId, question_ids: ids, expires_at: null });
}

function fourSet(): AskUserSet {
  const set = readAskUserToolCall({ args: JSON.stringify(FOUR), result: pendingResult(), status: "done" });
  if (!set) throw new Error("fixture set did not parse");
  return set;
}

describe("ask-user input validation (shared cases with the Python tool)", () => {
  it.each(cases.ask_user)("$name", (testCase) => {
    if (testCase.ok) {
      const call = validateAskUserInput(testCase.args);
      expect(call.questions.map((question) => question.id)).toEqual(testCase.question_ids);
      for (const [id, labels] of Object.entries(testCase.recommended ?? {})) {
        const question = call.questions.find((entry) => entry.id === id)!;
        expect(question.options.filter((option) => option.recommended).map((option) => option.label)).toEqual(labels);
      }
      for (const [id, labels] of Object.entries((testCase as { labels?: Record<string, string[]> }).labels ?? {})) {
        const question = call.questions.find((entry) => entry.id === id)!;
        expect(question.options.map((option) => option.label)).toEqual(labels);
      }
    } else {
      expect(() => validateAskUserInput(testCase.args)).toThrow(AskUserInputError);
      expect(() => validateAskUserInput(testCase.args)).toThrow(testCase.error!);
    }
  });

  it.each(cases.reply_to_question)("reply: $name", (testCase) => {
    if (testCase.ok) {
      expect(validateReplyToQuestionInput(testCase.args).text).toBe(String(testCase.args.text).trim());
    } else {
      expect(() => validateReplyToQuestionInput(testCase.args)).toThrow(testCase.error!);
    }
  });
});

describe("reading the tool row", () => {
  it("matches the tool name as Claude, Codex and bare transports spell it", () => {
    for (const name of ["lens_ask_user", "mcp__lens__lens_ask_user", "lens/lens_ask_user"]) {
      expect(isAskUserToolName(name)).toBe(true);
    }
    for (const name of ["lens_ask_user_v2", "ask_user", "AskUserQuestion", "mcp__lens__lens_reply_to_question"]) {
      expect(isAskUserToolName(name)).toBe(false);
    }
    expect(isReplyToQuestionToolName("mcp__lens__lens_reply_to_question")).toBe(true);
  });

  it("builds the set only from a completed call with a pending result whose ids agree", () => {
    const set = fourSet();
    expect(set.setId).toBe("ask_0123456789ab");
    expect(set.questions.map((question) => question.header)).toEqual(["Widgets", "Edit mode", "Tabs", "Layouts"]);
    expect(readAskUserToolCall({ args: FOUR, result: pendingResult(), status: "running" })).toBeNull();
    expect(readAskUserToolCall({ args: FOUR, result: pendingResult(), status: "error" })).toBeNull();
    expect(readAskUserToolCall({ args: FOUR, result: "", status: "done" })).toBeNull();
    expect(readAskUserToolCall({ args: FOUR, result: pendingResult("ask_0123456789ab", ["q1"]), status: "done" })).toBeNull();
    expect(readAskUserToolCall({ args: { questions: [] }, result: pendingResult(), status: "done" })).toBeNull();
    // Double-encoded arguments (claude harness rows) still read.
    expect(readAskUserToolCall({ args: JSON.stringify(JSON.stringify(FOUR)), result: pendingResult(), status: "done" })?.setId)
      .toBe("ask_0123456789ab");
  });

  it("validates transcript sets and honors the declared mode and source time", () => {
    expect(readAskUserTranscriptSet({ ...FOUR, mode: "sterile", expires_in_seconds: 60 }, "sample", 100)?.expiresAt).toBe(60_100);
    expect(readAskUserTranscriptSet({ ...FOUR, mode: "sterile" }, "sample", 100)?.mode).toBe("sterile");
    expect(readAskUserTranscriptSet(FOUR, "bad id", 100)).toBeNull();
    expect(readAskUserTranscriptSet({ questions: [{}] }, "sample", 100)).toBeNull();
    expect(fourSet().mode).toBe("interactive");
  });

  it("preserves question ids that coincide with object properties", () => {
    const set = fourSet();
    set.questions = [{ ...set.questions[0]!, id: "__proto__" }, { ...set.questions[1]!, id: "constructor" }];
    const drafts = { ["__proto__"]: { selected: ["Core four"], other: null, skipped: false } };
    expect(collectAnswers(set, drafts)).toEqual({ ["__proto__"]: "Core four" });
  });

  it("reads an absolute expiry from the result", () => {
    const set = readAskUserToolCall({
      args: FOUR,
      result: JSON.stringify({ status: "pending", set_id: "ask_0123456789ab", question_ids: ["widgets", "edit", "tabs", "layouts"], expires_at: "2026-11-22T10:10:00Z" }),
      status: "done",
    });
    expect(set?.expiresAt).toBe(Date.parse("2026-11-22T10:10:00Z"));
  });
});

describe("answers", () => {
  it("leaves a recommended option unanswered until the user chooses", () => {
    expect(initialQuestionDraft()).toEqual({ selected: [], other: null, skipped: false });
  });

  it("returns exactly the chosen answers: skipped omitted, Other text, multi-select", () => {
    const set = fourSet();
    const answers = collectAnswers(set, {
      widgets: { selected: ["Core four"], other: null, skipped: false },
      edit: { selected: ["Edit mode with a tray"], other: "Prefer a list for now", skipped: false },
      tabs: { selected: ["Keep the tabs"], other: null, skipped: true },
      layouts: { selected: ["Focus + rail", "No cards"], other: "Kanban", skipped: false },
    });
    expect(answers).toEqual({
      widgets: "Core four",
      edit: "Prefer a list for now",
      layouts: ["No cards", "Focus + rail", "Kanban"],
    });
    // The skipped question is not filled with its recommended value.
    expect("tabs" in answers).toBe(false);
  });

  it("omits a question with nothing chosen and ignores labels the set does not have", () => {
    const set = fourSet();
    expect(collectAnswers(set, {
      widgets: { selected: ["Not an option"], other: "   ", skipped: false },
      edit: { selected: [], other: null, skipped: false },
      tabs: { selected: ["Keep the tabs"], other: null, skipped: true },
      layouts: { selected: [], other: null, skipped: false },
    })).toEqual({});
  });

  it("formats an answers message an agent and a person can both read", () => {
    const set = fourSet();
    const text = formatAnswersMessage(set, { widgets: "All of them", layouts: ["No cards", "Focus + rail"] });
    expect(text.split("\n").slice(0, 3)).toEqual([
      "[lens_ask_user ask_0123456789ab · answers]",
      "Widgets: All of them",
      "Layouts: No cards, Focus + rail",
    ]);
    expect(parseAskUserMarker(text)).toEqual({
      kind: "answers",
      setId: "ask_0123456789ab",
      status: "accept",
      answers: { widgets: "All of them", layouts: ["No cards", "Focus + rail"] },
    });
  });

  it("formats a decline with no answers", () => {
    const text = formatDeclineMessage(fourSet());
    expect(text.startsWith("[lens_ask_user ask_0123456789ab · declined]")).toBe(true);
    expect(parseAskUserMarker(text)).toEqual({ kind: "answers", setId: "ask_0123456789ab", status: "decline", answers: {} });
  });
});

describe("question threads", () => {
  it("reads an agent's plain tagged reply with all of its paragraphs", () => {
    const tag = "[lens_ask_user ask_01 · question edit]";
    for (const text of ["Yes.", "Drag a handle.\n\nThe tray handles additions."]) {
      expect(parseAskUserMarker(`${tag}\n${text}`)).toEqual({
        kind: "thread", setId: "ask_01", questionId: "edit", text,
      });
    }
  });

  it("references the question in plain self-contained text and round-trips", () => {
    const set = fourSet();
    const text = formatQuestionThreadMessage(set, set.questions[1]!, "  What does the tray look like?  ");
    expect(text).toBe(
      "[lens_ask_user ask_0123456789ab · question edit]\nAbout \"Edit mode\": How do you add and remove widgets?\n\nWhat does the tray look like?",
    );
    expect(parseAskUserMarker(text)).toEqual({
      kind: "thread",
      setId: "ask_0123456789ab",
      questionId: "edit",
      text: "What does the tray look like?",
    });
  });

  it("never reads an ordinary message as a marker", () => {
    for (const body of [
      "Widgets: All of them",
      "see [lens_ask_user ask_0123456789ab · answers] above",
      "[lens_ask_user ask_0123456789ab · question edit]",
      "[lens_ask_user ask_0123456789ab · answers]\n```answers\nnot json\n```",
    ]) {
      expect(parseAskUserMarker(body)).toBeNull();
    }
  });
});
