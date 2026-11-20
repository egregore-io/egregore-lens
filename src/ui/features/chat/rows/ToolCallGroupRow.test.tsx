// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import type { ToolCallChip } from "@/lib/types";
import { ToolCallGroupRow } from "./ToolCallGroupRow";
import { ToolCallRow } from "./ToolCallRow";
import { ShellTerminal, parseShellRun } from "./tool-call/ShellTerminal";

afterEach(cleanup);
const call = (overrides: Partial<ToolCallChip> = {}): ToolCallChip => ({
  id: "call", kind: "tool_call", name: "read_file", params: { path: "a.ts" },
  status: "unknown" as ToolCallChip["status"], timestamp: 1, ...overrides,
});

test("unknown row is inspectable and upgrades only on explicit outcome", () => {
  const view = render(<ToolCallRow chip={call({ result: "partial" })} open raw />);
  expect(view.container.textContent).toContain("Result unavailable");
  expect(view.container.textContent).toContain("partial");
  expect(view.container.querySelector(".lens-tool-spin")).toBeNull();
  view.rerender(<ToolCallRow chip={call({ status: "done", result: "" })} />);
  expect(view.container.textContent).not.toContain("Result unavailable");
  expect(view.container.textContent).toContain("done");
  view.rerender(<ToolCallRow chip={call({ status: "error", error: "failed" })} />);
  expect(view.container.textContent).toContain("error");
});

test("unknown group has no success glyph or successful file count", () => {
  const view = render(<ToolCallGroupRow calls={[call()]} />);
  expect(view.container.querySelector('.lens-tool-group[data-status="unknown"]')).not.toBeNull();
  expect(view.container.textContent).toContain("Result unavailable");
  expect(view.container.textContent).not.toContain("explored");
  expect(view.container.querySelector(".lucide-circle-check, .lucide-circle-check-big")).toBeNull();
  view.rerender(<ToolCallGroupRow calls={[call({ status: "done" })]} />);
  expect(view.container.querySelector('.lens-tool-group[data-status="done"]')).not.toBeNull();
});

test("shell keeps partial output and per-call uncertainty after group errors", () => {
  const view = render(<ShellTerminal calls={[
    call({ name: "bash", params: { command: "echo hi" }, result: "partial" }),
    call({ id: "second", name: "bash", status: "error", error: "failed" }),
  ]} />);
  expect(view.container.querySelector('.lens-tool-shell-status[data-status="error"]')).not.toBeNull();
  expect(view.container.textContent).toContain("Result unavailable");
  expect(view.container.textContent).toContain("partial");
});

test("unknown shell doesn't discard incomplete structured output", () => {
  const run = parseShellRun(call({ name: "bash", params: { command: "echo hi" },
    result: "<shell><current_input>echo hi</current_input><current_output>available bytes" }));
  expect(run.output).toContain("available bytes");
});

test("unknown shell retains exact command ownership for a late partial slot", () => {
  const run = parseShellRun(call({ name: "bash", params: { command: "wc -l src/main.rs" },
    result: "<shell><shell_history>$ wc -l src/main.rs\n420 src/main.rs</shell_history><current_input>cargo build</current_input><current_output>Compiling" }));
  expect(run.output).toBe("420 src/main.rs");
});

test("shell aggregate uncertainty is neutral; explicit empty done stays success", () => {
  const view = render(<ShellTerminal calls={[call({ name: "bash" })]} />);
  expect(view.container.querySelector('.lens-tool-shell-status[data-status="unknown"]')).not.toBeNull();
  view.rerender(<ShellTerminal calls={[call({ name: "bash", status: "done", result: "" })]} />);
  expect(view.container.textContent).not.toContain("Result unavailable");
  expect(view.container.querySelector(".lens-tool-shell-status")).toBeNull();
});
