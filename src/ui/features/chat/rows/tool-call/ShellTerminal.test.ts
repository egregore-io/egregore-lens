import { test } from "vitest";
import assert from "node:assert/strict";
import type { ToolCallChip } from "@/lib/types";
import { parseShellRun } from "./ShellTerminal";

function chip(overrides: Partial<ToolCallChip>): ToolCallChip {
  return {
    id: "t1",
    kind: "tool_call",
    name: "shell_execute",
    params: {},
    status: "done",
    timestamp: 1,
    ...overrides,
  };
}

// The wire shape egregore renders for a completed shell op: the op's own
// command sits in <current_input> with its output in <current_output>;
// <shell_history> carries only the commands that ran BEFORE it.
function shellResult({
  history = "",
  input,
  output,
}: {
  history?: string;
  input: string;
  output: string;
}): string {
  return [
    '<scaffold_result tool_name="shell_execute" success="True" scaffold_type="shell">',
    '<shell session="abc123" cwd="/repo" history_count="2" tokens="10" max_tokens="100">',
    `<shell_history>${history}</shell_history>`,
    `<current_input>${input}</current_input>`,
    `<current_output exit_code="0" success="true">${output}</current_output>`,
    "</shell>",
    "</scaffold_result>",
  ].join("\n");
}

test("done chip reads its own <current_output>, not the history tail", () => {
  const run = parseShellRun(
    chip({
      params: { command: "git status" },
      result: shellResult({
        history: "$ ls -la\nprevious listing",
        input: "git status",
        output: "On branch main",
      }),
    }),
  );
  assert.equal(run.command, "git status");
  assert.equal(run.cwd, "/repo");
  assert.equal(run.output, "On branch main");
});

test("late render: command already folded into history is found there", () => {
  const run = parseShellRun(
    chip({
      params: { command: "wc -l src/main.rs" },
      result: shellResult({
        history: "$ wc -l src/main.rs\n420 src/main.rs\n$ cargo check\nFinished",
        input: "cargo build",
        output: "Compiling…",
      }),
    }),
  );
  assert.equal(run.output, "420 src/main.rs");
});

test("xml entities in the output decode", () => {
  const run = parseShellRun(
    chip({
      params: { command: "grep -r needle" },
      result: shellResult({
        input: "grep -r needle",
        output: "a &amp;&amp; b &lt;ok&gt; &quot;quoted&quot;",
      }),
    }),
  );
  assert.equal(run.output, 'a && b <ok> "quoted"');
});

test("done chip with a null result is a prompt-only line", () => {
  const run = parseShellRun(chip({ params: { command: "true" }, result: null }));
  assert.equal(run.output, "");
});

test("running chip that owns the current slot shows the live tail", () => {
  const run = parseShellRun(
    chip({
      status: "running",
      params: { command: "tail -f log" },
      result: shellResult({
        history: "$ echo hi\nhi",
        input: "tail -f log",
        output: "line one",
      }),
    }),
  );
  assert.equal(run.output, "line one\n\nrunning...");
});
