import { SquareTerminal } from "lucide-react";
import type { ToolCallChip } from "@/lib/types";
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
  const runs = calls.map((chip) => ({ chip, run: parseShellRun(chip) }));
  const status = calls.some((call) => call.status === "error")
    ? "error"
    : calls.some((call) => call.status === "running")
      ? "running"
      : "done";
  const cwd =
    [...runs].reverse().find(({ run }) => run.cwd)?.run.cwd ?? null;

  return (
    <div className="lens-shell-terminal u-min-w-0">
      <div className="lens-tool-shell-head u-row u-gap-2">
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
        <span className="lens-tool-shell-status u-shrink-0" data-status={status}>
          {status}
        </span>
      </div>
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
          </div>
        ))}
      </div>
    </div>
  );
}

function parseShellRun(chip: ToolCallChip): ShellRun {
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
  const cwd = shellAttrs.get("cwd") ?? stringParam(chip.params.cwd) ?? null;

  if (chip.status === "running" && !history && !rawBody.trim()) {
    return { command, cwd, output: "running..." };
  }

  if (chip.status === "running") {
    const currentOutputMatch = shellBody.match(
      /<current_output\b[^>]*>([\s\S]*?)<\/current_output>/i,
    );
    const liveOutput = history
      ? shellHistoryOutputForCommand(history, command)
      : currentOutputMatch
        ? decodeXmlEntities(currentOutputMatch[1]).trim()
        : decodeXmlEntities(rawBody)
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

function shellHistoryOutputForCommand(history: string, command: string): string {
  const normalized = history.replace(/\r\n/g, "\n").trim();
  if (!normalized) return "";
  if (!normalized.includes("\n$ ")) {
    return stripShellHistoryPrompt(normalized);
  }

  const blocks = normalized.split(/\n(?=\$ )/g);
  const target = normalizeShellCommand(command);
  const matchingBlock = target
    ? [...blocks]
        .reverse()
        .find((block) => {
          const firstLine = block.split("\n", 1)[0] ?? "";
          const blockCommand = firstLine.replace(/^\$\s*/, "");
          return normalizeShellCommand(blockCommand) === target;
        })
    : null;

  return stripShellHistoryPrompt(matchingBlock ?? blocks[blocks.length - 1] ?? "");
}

function normalizeShellCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}
