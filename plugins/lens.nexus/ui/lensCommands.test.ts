import { describe, expect, it } from "vitest";
import { ASK_USER_TOOL, readAskUserToolCall } from "@/ui/features/chat/askUser/askUserModel";
import fixture from "@/testing/fixtures/askUser/ask-user-envelope.json";
import { ASK_USER_COMMAND } from "./askUserCommand";
import { LENS_COMMAND_TYPES, readLensCommand } from "./lensCommandRegistry";
import { MAX_COMMAND_BYTES, parseLensCommandEnvelope, readLensCommandOfType } from "./lensCommands";

const thread = '{"type":"message-thread","source":"action-board","payload":{"id":"T-63/TH-1","type":"task","seq":0,"content":"Can you check?"}}';

function command(type: unknown, source: unknown, payload: unknown) {
  return JSON.stringify({ type, source, payload });
}

describe("Lens command envelope", () => {
  it("reads the common shape: one object with exactly type, source and payload.id", () => {
    expect(parseLensCommandEnvelope(fixture.envelope)).toMatchObject({
      type: "ask-user", source: "translator", id: "ask_fixture1", trailingText: null,
    });
    expect(parseLensCommandEnvelope(`  ${thread}\n`)?.type).toBe("message-thread");
  });

  it.each([
    ["not an object", "[1,2]"],
    ["prose first", `see ${thread}`],
    ["a fourth key", JSON.stringify({ type: "ask-user", source: "a", payload: { id: "x" }, v: 2 })],
    ["no source", JSON.stringify({ type: "ask-user", payload: { id: "x" }, extra: 1 })],
    ["type not kebab-case", command("Ask_User", "a", { id: "x" })],
    ["type too long", command("a".repeat(33), "a", { id: "x" })],
    ["empty source", command("ask-user", " ", { id: "x" })],
    ["source on two lines", command("ask-user", "a\nb", { id: "x" })],
    ["source too long", command("ask-user", "s".repeat(65), { id: "x" })],
    ["payload not an object", command("ask-user", "a", ["x"])],
    ["no payload id", command("ask-user", "a", { questions: [] })],
    ["id with a space", command("ask-user", "a", { id: "a b" })],
    ["id too long", command("ask-user", "a", { id: "i".repeat(129) })],
    ["broken JSON", '{"type":"ask-user",'],
  ])("leaves a body that is not an envelope plain: %s", (_name, body) => {
    expect(parseLensCommandEnvelope(body)).toBeNull();
    expect(readLensCommand(body, { when: 1 })).toBeNull();
  });

  it("is bounded in bytes, as C34 bounds requests", () => {
    const filler = "é".repeat(Math.ceil(MAX_COMMAND_BYTES / 2));
    expect(parseLensCommandEnvelope(command("ask-user", "a", { id: "x", note: filler }))).toBeNull();
  });
});

describe("Lens command registry", () => {
  it("holds the comment thread first and ask-user second", () => {
    expect(LENS_COMMAND_TYPES.map((definition) => definition.type)).toEqual(["message-thread", "ask-user"]);
  });

  it("routes each body to its type, and leaves an unknown type plain", () => {
    expect(readLensCommand(thread, { when: 1 })).toEqual({
      type: "message-thread", value: { taskRef: "T-63", threadRef: "TH-1", content: "Can you check?" },
    });
    expect(readLensCommand(fixture.envelope, { when: 1 })?.type).toBe("ask-user");
    expect(readLensCommand(command("file-report", "helper", { id: "R-1" }), { when: 1 })).toBeNull();
  });

  it("draws the same card from the envelope as from the tool call with the same questions", () => {
    const fromCommand = readLensCommandOfType(ASK_USER_COMMAND, fixture.envelope, { when: 5 });
    const fromTool = readAskUserToolCall({
      args: fixture.input,
      result: { tool: ASK_USER_TOOL, status: "pending", set_id: "ask_fixture1", question_ids: ["q1", "next"], expires_at: null },
      status: "done",
    });
    expect(fromCommand).not.toBeNull();
    expect(fromCommand).toEqual(fromTool);
  });

  it("refuses an ask-user payload the tool would refuse, and any text after it", () => {
    const payload = JSON.parse(fixture.envelope).payload;
    const withOther = { ...payload, questions: [{ ...payload.questions[0], options: [{ label: "Other" }, { label: "B" }] }] };
    for (const body of [
      command("ask-user", "coordinator", withOther),
      command("ask-user", "coordinator", { ...payload, id: "has/slash" }),
      command("ask-user", "coordinator", { ...payload, extra: true }),
      `${fixture.envelope}\nAnd one more thing`,
    ]) {
      expect(readLensCommandOfType(ASK_USER_COMMAND, body, { when: 5 })).toBeNull();
    }
  });
});
