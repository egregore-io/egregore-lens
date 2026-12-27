import { describe, expect, it } from "vitest";
import { encodeReply, parseReply } from "./replyEnvelope";

const task = { id: "T-1/TH-1", type: "task" };
const content = '  first line\n\t"second line"  \n';
const encode = (payload: unknown, source = "action-board") =>
  JSON.stringify({ type: "message-thread", source, payload });

describe("message-thread reply envelopes", () => {
  it("preserves the complete JSON content and ignores the sender's sequence", () => {
    const body = encode({ ...task, seq: 90, content });
    expect(parseReply("\u001c \n " + body + "\u0085")).toEqual({ discussion: task.id, subjectType: task.type, content });
    expect(parseReply(JSON.stringify(JSON.parse(body), null, 2))).toEqual(parseReply(body));
  });

  it("removes just the pipeline line ending after a header, preserving later JSON", () => {
    const header = encode({ id: "D-12/TH-3", type: "decision" });
    const trailing = content + '{"answer":"yes"}\r\n';
    expect(parseReply("\n \t" + header + "\r\n" + trailing + "\r\n")).toEqual({
      discussion: "D-12/TH-3", subjectType: "decision", content: trailing,
    });
  });

  it.each(["file", "file_mark"])("discards all echoed file locations for %s", type => {
    const payload = { type, id: "TH-2", at: { path: "/doc" }, path: "/doc", start_line: 1,
      end_line: 2, block: "list_item", quote: "text", anchor: "text", drifted: true };
    const result = { discussion: "TH-2", subjectType: type, content };
    expect(parseReply(encode({ ...payload, content }, "file-reader"))).toEqual(result);
    expect(parseReply(encode(payload, "file-reader") + "\n" + content + "\n")).toEqual(result);
    expect(parseReply(encode({ ...payload, content }))).toBeNull();
  });

  it("leaves subject lookup and content admission to the thread owner", () => {
    expect(parseReply(encode({ id: "elsewhere", type: "future", content: "" })))
      .toEqual({ discussion: "elsewhere", subjectType: "future", content: "" });
  });

  it("refuses ambiguous bodies, unsupported fields and malformed headers", () => {
    const valid = encode({ ...task, content });
    for (const body of [
      "plain", "{bad", "prefix " + valid, "\ufeff\ufeff" + valid, " \ufeff" + valid, encode(task), encode(task) + "\n \t",
      valid + "\ntrailing text", valid + "\n" + valid, encode(null), encode([]), encode({ ...task, content: null }),
      encode({ ...task, content: [] }), encode({ ...task, content, id: 1 }), encode({ ...task, content, type: null }),
      encode({ ...task, content, history: "command" }), encode({ ...task, content, reply: "command" }),
      encode({ ...task, content, path: "/doc" }), encode({ ...task, content }, "file-reader"),
      encode({ ...task, content }, "other"), encode({ ...task, type: "file", content }),
      valid.replace("message-thread", "other"), valid.replace("{", '{"extra":true,'),
      valid.replace('"payload":', '"payload":NaN,"other":'), encode({ ...task, content, seq: 1 }).replace('"seq":1', '"seq":Infinity'),
    ]) expect(parseReply(body)).toBeNull();
  });

  it("accepts one initial BOM without relaxing header checks or trimming the answer", () => {
    const answer = " é ü 日本 '$HOME' \"quotes\" `tick`  ";
    for (const end of ["", "\n", "\r\n"]) {
      expect(parseReply("\ufeff" + encode(task) + "\r\n" + answer + end)?.content).toBe(answer);
      expect(parseReply("\ufeff" + encode({ ...task, extra: 1 }) + "\r\n" + answer + end)).toBeNull();
    }
    expect(parseReply("\ufeff" + encode({ ...task, content }))?.content).toBe(content);
  });

  it("requires Unicode scalar values in all three returned fields", () => {
    for (const key of ["id", "type", "content"]) {
      expect(parseReply(encode({ ...task, content, [key]: "\ud800" }))).toBeNull();
    }
    expect(parseReply(encode(task) + "\n\udc00")).toBeNull();
    expect(parseReply(encode({ ...task, content: "✅ 💡" }))?.content).toBe("✅ 💡");
  });
});

it("rejects malformed original DM identifiers instead of falling back to sequence", () => {
  for (const replyToMessageId of [true, 7, null, "", " id", "x\n", "a".repeat(257)]) {
    expect(parseReply(encode({ ...task, content, replyToMessageId }))).toBeNull();
  }
});

describe("addressed replies", () => {
  it.each([
    ["T-63/TH-1", "task"], ["D-9/TH-1", "decision"], ["TH-1", "file"], ["TH-1", "file_mark"],
  ])("keeps the discussion, parent entry and DM separate for %s (%s)", (discussion, subjectType) => {
    const address = "TH-1:002:00f";
    const body = encodeReply(discussion, subjectType, content, "m-1", address);
    expect(JSON.parse(body).payload).toEqual({ id: discussion, type: subjectType, content, replyToMessageId: "m-1", address });
    expect(parseReply(body)).toEqual({ discussion, subjectType, content, replyToMessageId: "m-1", address });
    expect(parseReply(encodeReply(discussion, subjectType, content, undefined, address)))
      .toEqual({ discussion, subjectType, content, address });
  });

  it("accepts an address in a header and preserves legacy envelopes", () => {
    const header = encode({ ...task, address: "TH-1:fff" });
    expect(parseReply(header + "\n" + content + "\n")).toEqual({ discussion: task.id, subjectType: "task", content, address: "TH-1:fff" });
    expect(encodeReply(task.id, task.type, content, "m-1")).toBe(encode({ ...task, content, replyToMessageId: "m-1" }));
    expect(() => encodeReply(task.id, task.type, content)).toThrow();
  });

  it("never falls back to an older format for a malformed or unrelated parent", () => {
    for (const address of [null, 1, false, "", "TH-1", "T-1/TH-1:001", "TH-10:001", "TH-1:1", "TH-1:000", "TH-1:00A"]) {
      expect(parseReply(encode({ ...task, content, replyToMessageId: "m-1", address }))).toBeNull();
    }
    for (const id of ["bad", "T-1/TH-1:001", "TH-2"]) {
      expect(parseReply(encode({ ...task, id, content, address: "TH-1:001" }))).toBeNull();
    }
    expect(() => encodeReply(task.id, task.type, content, "m-1", "TH-2:001")).toThrow();
    expect(() => encodeReply(task.id, task.type, content, "", "TH-1:001")).toThrow();
  });
});
