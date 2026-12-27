import { describe, expect, it } from "vitest";
import type { ToolCallChip } from "@/lib/types";
import { stepText } from "@/ui/features/chat/versions/stepWords";
import { projectToolForLocalCache } from "./chatCacheProjection";
import type { NexusObserveToolCall } from "./runtime";

const read = (tool: NexusObserveToolCall) => {
  const { kind, where, files, lines } = stepText({ id: "t", kind: "tool_call", name: tool.name, params: JSON.parse(tool.args || "{}"), status: "done", timestamp: 1 } as ToolCallChip);
  return { kind, where, files, lines };
};
const tool = (name: string, args: object) => ({ id: "t", name, status: "done", args: JSON.stringify(args), result: "ok" }) as NexusObserveToolCall;

describe("a step in the stored copy of a chat reads as in the chat itself", () => {
  it.each([
    ["reading", tool("Read", { file_path: "/work/a.ts" })],
    ["a command", tool("Bash", { command: "npm test" })],
    ["a change", tool("Edit", { file_path: "/work/a.ts", old_string: "same\nold \"x\" \\n\nend", new_string: "same\nnew\nmore\nend" })],
    ["a change that only adds", tool("Edit", { file_path: "/work/a.ts", old_string: "", new_string: "one\ntwo" })],
    ["a patch over two files", tool("apply_patch", { input: "*** Begin Patch\n*** Update File: /work/a.ts\n@@\n-old\n+new\n+more\n*** Add File: /work/b.ts\n+first\n*** End Patch" })],
  ])("%s", (_name, given) => {
    const stored = projectToolForLocalCache(given);
    // It is projected once when it is written and once more when it is read.
    for (const one of [stored, projectToolForLocalCache(stored)]) {
      expect(read(one)).toEqual(read(given));
      expect(one.result).toBe("");
    }
    expect(stored.args).not.toContain("more");
  });
});
