import { useState } from "react";
import { ChevronDown, SquareTerminal } from "lucide-react";
import type { ToolCallChip } from "@/lib/types";
import { DisclosureBody } from "./DisclosureBody";
import type { ShellRun } from "./types";
import { stringifyResult, stringParam } from "./values";
import {
  decodeXmlEntities,
  parseXmlAttrs,
  tryParseXml,
} from "./xml";

// One terminal for a consecutive run of shell calls: a single scrollable
// scrollback where each command is a prompt line followed by its output —
// not N chips with N menus. The group header carries the count.

export function ShellTerminal({ calls }: { calls: ToolCallChip[] }) {
  // The header toggles the scrollback closed — a long transcript shouldn't
  // be un-hideable. Default open (the terminal IS the content).
  const [collapsed, setCollapsed] = useState(false);
  const runs = calls.map((chip) => ({ chip, run: parseShellRun(chip) }));
  const status = calls.some((call) => call.status === "error")
    ? "error"
    : calls.some((call) => call.status === "running")
      ? "running"
      : calls.some((call) => call.status === "stopped")
        ? "stopped"
        : calls.some((call) => call.status === "unknown")
          ? "unknown"
          : "done";
  const cwd =
    [...runs].reverse().find(({ run }) => run.cwd)?.run.cwd ?? null;

  return (
    <div className="lens-shell-terminal u-min-w-0">
      <button
        type="button"
        className="lens-tool-shell-head u-row u-gap-2"
        onClick={() => setCollapsed((previous) => !previous)}
        title={collapsed ? "Show scrollback" : "Hide scrollback"}
      >
        <SquareTerminal className="lens-tool-shell-glyph lens-tool-icon-md u-shrink-0" />
        <span className="lens-tool-shell-title">Shell</span>
        <span className="lens-tool-shell-count u-shrink-0">
          {calls.length === 1 ? "1 command" : `${calls.length} commands`}
        </span>
        {cwd && (
          <span
            className="lens-tool-shell-cwd u-min-w-0 u-truncate"
            title={cwd}
          >
            {cwd}
          </span>
        )}
        {/* "done" is the default state — only running/error are worth ink,
            and muted at that. */}
        {status !== "done" ? (
          <span className="lens-tool-shell-status u-shrink-0" data-status={status}>
            {status === "unknown" ? "Result unavailable" : status}
          </span>
        ) : null}
        <ChevronDown
          className="lens-tool-shell-caret u-shrink-0"
          data-open={collapsed ? "false" : "true"}
        />
      </button>
      <DisclosureBody open={!collapsed}>
        <div className="lens-shell-terminal-body u-min-w-0">
          {runs.map(({ chip, run }) => (
            <div
              key={chip.id}
              className="lens-tool-shell-block"
              data-status={chip.status}
            >
              <div className="lens-tool-shell-cmd">
                <span className="lens-tool-shell-prompt u-shrink-0">❯</span>
                <span className="u-min-w-0">{run.command || chip.name}</span>
              </div>
              {run.output ? (
                <pre className="lens-tool-shell-output">{run.output}</pre>
              ) : null}
              {chip.status === "unknown" ? (
                <span className="lens-tool-shell-status" data-status="unknown">Result unavailable</span>
              ) : null}
            </div>
          ))}
        </div>
      </DisclosureBody>
    </div>
  );
}

export function parseShellRun(chip: ToolCallChip): ShellRun {
  // A done call with a null result has no output — a prompt-only line is
  // more terminal-like than a literal "null". Checked on the VALUE, not the
  // stringified form, so a command that genuinely printed "null" still shows.
  const rawResponse =
    chip.result != null
      ? stringifyResult(chip.result)
      : null;
  const xml = rawResponse ? tryParseXml(rawResponse) : null;
  const command =
    stringParam(chip.params.command) || stringParam(chip.params.cmd);
  const rawBody = xml?.body ?? rawResponse ?? "";
  // Greedy body match (to the LAST closing tag): a command that prints a
  // literal </shell> must not cut the transcript short.
  const shellMatch = rawBody.match(/<shell\b([^>]*)>([\s\S]*)<\/shell>/i);
  const shellAttrs = shellMatch ? parseXmlAttrs(shellMatch[1]) : new Map();
  const shellBody = shellMatch ? shellMatch[2] : rawBody;
  const historyMatch = shellBody.match(
    /<shell_history\b[^>]*>([\s\S]*?)<\/shell_history>/i,
  );
  const history = historyMatch ? decodeXmlEntities(historyMatch[1]).trim() : "";
  // The op's OWN output slot: the shell state render carries the executed
  // command in <current_input> and its output in <current_output>.
  // <shell_history> only holds commands that ran BEFORE this op.
  const currentInput = decodeXmlEntities(
    shellBody.match(/<current_input\b[^>]*>([\s\S]*?)<\/current_input>/i)?.[1] ?? "",
  ).trim();
  const incompleteOutput = chip.status === "unknown" && !/<\/current_output>/i.test(shellBody)
    ? shellBody.match(/<current_output\b[^>]*>([\s\S]*)$/i)?.[1]
    : undefined;
  const currentOutput = decodeXmlEntities(
    shellBody.match(/<current_output\b[^>]*>([\s\S]*?)<\/current_output>/i)?.[1] ?? incompleteOutput ?? "",
  ).trim();
  const ownsCurrentSlot = commandsMatch(currentInput, command);
  const cwd = shellAttrs.get("cwd") ?? stringParam(chip.params.cwd) ?? null;

  if (chip.status === "running" && !history && !rawBody.trim()) {
    return { command, cwd, output: "running..." };
  }

  if (chip.status === "running") {
    const liveOutput = ownsCurrentSlot
      ? currentOutput
      : history
        ? shellHistoryOutputForCommand(history, command)
        : currentOutput ||
          decodeXmlEntities(rawBody)
            .replace(/<\/?shell[^>]*>/gi, "")
            .replace(/<current_input\b[^>]*>[\s\S]*?<\/current_input>/gi, "")
            .replace(/<\/?current_output[^>]*>/gi, "")
            .trim();
    return {
      command,
      cwd,
      output: [liveOutput, "running..."].filter(Boolean).join("\n\n"),
    };
  }

  if (chip.status === "error") {
    return {
      command,
      cwd,
      output: chip.error ?? "Shell command failed.",
    };
  }

  // Finished command, in order of specificity — the op's own
  // current_input/current_output slot, then its entry in shell_history
  // (late render or re-run command), then best-effort fallbacks.
  if (ownsCurrentSlot) {
    return { command, cwd, output: currentOutput };
  }
  const historyBlock = history ? shellHistoryBlockForCommand(history, command) : null;
  if (historyBlock != null) {
    return { command, cwd, output: stripShellHistoryPrompt(historyBlock) };
  }
  if (currentOutput) {
    return { command, cwd, output: currentOutput };
  }
  if (history) {
    const output = shellHistoryOutputForCommand(history, command);
    return { command, cwd, output: output || history };
  }

  const cleanedBody = decodeXmlEntities(rawBody)
    .replace(/^✅\s*\*\*shell::execute\*\*\s*/i, "")
    .replace(/<\/?shell[^>]*>/gi, "")
    .replace(/<\/?shell_history[^>]*>/gi, "")
    .trim();
  return { command, cwd, output: cleanedBody };
}

function stripShellHistoryPrompt(history: string): string {
  const normalized = history.replace(/\r\n/g, "\n").trim();
  if (!normalized.startsWith("$ ")) return normalized;
  return normalized.split("\n").slice(1).join("\n").trimStart();
}

// The history segment whose prompt line is this command, or null — no
// "closest guess" fallback; callers decide what a miss means.
function shellHistoryBlockForCommand(
  history: string,
  command: string,
): string | null {
  const normalized = history.replace(/\r\n/g, "\n").trim();
  const target = normalizeShellCommand(command);
  if (!normalized || !target) return null;
  const blocks = normalized.includes("\n$ ")
    ? normalized.split(/\n(?=\$ )/g)
    : [normalized];
  return (
    [...blocks].reverse().find((block) => {
      const firstLine = block.split("\n", 1)[0] ?? "";
      const blockCommand = firstLine.replace(/^\$\s*/, "");
      return normalizeShellCommand(blockCommand) === target;
    }) ?? null
  );
}

function shellHistoryOutputForCommand(history: string, command: string): string {
  const normalized = history.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  if (!normalized.includes("\n$ ")) {
    return stripShellHistoryPrompt(normalized);
  }
  const matchingBlock = shellHistoryBlockForCommand(normalized, command);
  const blocks = normalized.split(/\n(?=\$ )/g);
  return stripShellHistoryPrompt(matchingBlock ?? blocks[blocks.length - 1] ?? "");
}

function commandsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  return normalizeShellCommand(a) === normalizeShellCommand(b);
}

function normalizeShellCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}
