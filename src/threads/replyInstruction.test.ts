// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_REPLY_COMMAND,
  DEFAULT_REPLY_LINE,
  howToAnswer,
  readCommentMessage,
  renderReplyLine,
  validateReplyInstruction,
  writeCommentMessage,
} from "./commentMessage";
import {
  isStandardReplyInstruction,
  readReplyInstruction,
  resetReplyInstruction,
  writeReplyInstruction,
} from "./replyInstructionSettings";

afterEach(() => {
  resetReplyInstruction();
});

describe("editable comment reply instruction", () => {
  it("matches the standard howToAnswer output by default", () => {
    expect(renderReplyLine("TH-8:001", readReplyInstruction(), true)).toBe(howToAnswer("TH-8:001", true));
    expect(renderReplyLine("TH-8:001", readReplyInstruction(), false)).toBe(howToAnswer("TH-8:001", false));
    expect(isStandardReplyInstruction(readReplyInstruction())).toBe(true);
    expect(validateReplyInstruction(readReplyInstruction())).toEqual({ valid: true, warning: null });
  });

  it("applies edited command and instruction line to the next comment and round-trips through readCommentMessage", () => {
    writeReplyInstruction({
      command: "mcp_reply_tool",
      line: 'Reply using {command} with {address}',
    });
    const current = readReplyInstruction();
    expect(isStandardReplyInstruction(current)).toBe(false);
    expect(validateReplyInstruction(current)).toEqual({ valid: true, warning: null });

    const body = writeCommentMessage({
      author: "Owner",
      on: "/work/notes.md:10",
      thread: "TH-8",
      comment: "Check this section",
      more: "lens thread history TH-8",
      address: "TH-8:001",
      command: true,
      replyInstruction: current,
    });
    expect(body).toContain("Reply using mcp_reply_tool with TH-8:001. More: lens thread history TH-8");

    const parsed = readCommentMessage(body);
    expect(parsed).toMatchObject({
      type: "message-thread",
      payload: {
        id: "TH-8",
        content: "Check this section",
      },
    });
  });

  it("warns and falls back to the standard line when the instruction no longer names a working way to reply", () => {
    const standard = howToAnswer("TH-8:001", true);
    const missingAddress = { command: DEFAULT_REPLY_COMMAND, line: "Please reply soon" };
    const missingCommand = { command: "", line: DEFAULT_REPLY_LINE };
    const noWorkingWay = { command: "custom-cli", line: "See {address} for context" };

    expect(validateReplyInstruction(missingAddress).valid).toBe(false);
    expect(validateReplyInstruction(missingCommand).valid).toBe(false);
    expect(validateReplyInstruction(noWorkingWay).valid).toBe(false);

    expect(renderReplyLine("TH-8:001", missingAddress, true)).toBe(standard);
    expect(renderReplyLine("TH-8:001", missingCommand, true)).toBe(standard);
    expect(renderReplyLine("TH-8:001", noWorkingWay, true)).toBe(standard);

    // Direct message beginning with {address} is still a working path without {command}.
    const direct = { command: "", line: "Send a message that begins with {address}" };
    expect(validateReplyInstruction(direct).valid).toBe(true);
    expect(renderReplyLine("TH-8:001", direct, true)).toBe("Send a message that begins with TH-8:001");
  });

  it("keeps comment text whole when the comment itself contains '. More: ' on the same line or after a line break", () => {
    const sameLine = 'He said "ok" See the plan. More: tomorrow';
    const withBreak = 'First line "quoted"\nSee the plan. More: tomorrow';

    for (const comment of [sameLine, withBreak]) {
      const body = writeCommentMessage({
        author: "Owner",
        on: "/work/notes.md:10",
        thread: "TH-8",
        comment,
        more: "lens thread history TH-8",
        address: "TH-8:001",
        command: true,
      });
      const parsed = readCommentMessage(body);
      expect(parsed).toMatchObject({
        type: "message-thread",
        payload: {
          id: "TH-8",
          content: comment,
        },
      });
    }

    // Even a truncated preview ending in a comment line with ". More: " is not stripped as a reply tail.
    const truncated = 'Owner, on /work/notes.md:10 (TH-8):\n"First line "quoted"\nSee the plan. More: tomorrow';
    expect(readCommentMessage(truncated)).toMatchObject({
      type: "message-thread",
      payload: {
        id: "TH-8",
        content: 'First line "quoted"\nSee the plan. More: tomorrow',
      },
    });
  });
});
