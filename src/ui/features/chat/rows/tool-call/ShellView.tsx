import { SquareTerminal } from "lucide-react";
import type { ToolCallChip } from "@/lib/types";
import type { ParsedXml, ShellTranscript } from "./types";
import { stringParam } from "./values";
import {
  decodeXmlEntities,
  parseXmlAttrs,
} from "./xml";

export function ShellView({
  chip,
  rawResponse,
  xml,
}: {
  chip: ToolCallChip;
  rawResponse: string | null;
  xml: ParsedXml | null;
}) {
  const shell = parseShellTranscript(chip, rawResponse, xml);
  const statusLabel =
    chip.status === "running"
      ? "running"
      : chip.status === "error"
        ? "error"
        : "done";

  return (
    <div className="lens-shell-transcript">
      <div className="lens-tool-shell-head u-row u-gap-2">
        <SquareTerminal className="lens-tool-shell-glyph lens-tool-icon-md u-shrink-0" />
        <span className="lens-tool-shell-title">Shell</span>
        {shell.cwd && (
          <span
            className="lens-tool-shell-cwd u-min-w-0 u-truncate"
            title={shell.cwd}
          >
            {shell.cwd}
          </span>
        )}
        <span className="lens-tool-shell-status u-shrink-0" data-status={statusLabel}>
          {statusLabel}
        </span>
      </div>
      <pre className="lens-tool-shell-pre u-min-w-0">
        <code>{shell.transcript}</code>
      </pre>
    </div>
  );
}

function parseShellTranscript(
  chip: ToolCallChip,
  rawResponse: string | null,
  xml: ParsedXml | null,
): ShellTranscript {
  const command = stringParam(chip.params.command) || stringParam(chip.params.cmd);
  const rawBody = xml?.body ?? rawResponse ?? "";
  const shellMatch = rawBody.match(/<shell\b([^>]*)>([\s\S]*?)<\/shell>/i);
  const shellAttrs = shellMatch ? parseXmlAttrs(shellMatch[1]) : new Map();
  const shellBody = shellMatch ? shellMatch[2] : rawBody;
  const historyMatch = shellBody.match(
    /<shell_history\b[^>]*>([\s\S]*?)<\/shell_history>/i,
  );
  const history = historyMatch ? decodeXmlEntities(historyMatch[1]).trim() : "";
  const cwd = shellAttrs.get("cwd") ?? stringParam(chip.params.cwd) ?? null;

  if (chip.status === "running" && !history && !rawBody.trim()) {
    return {
      cwd,
      transcript: command ? `$ ${command}\n\nrunning...` : "running...",
    };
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
      cwd,
      transcript:
        [formatShellTranscript(command, liveOutput), "running..."]
          .filter(Boolean)
          .join("\n\n"),
    };
  }

  if (chip.status === "error") {
    const error = chip.error ?? "Shell command failed.";
    return {
      cwd,
      transcript: command ? `$ ${command}\n\n${error}` : error,
    };
  }

  if (history) {
    const output = shellHistoryOutputForCommand(history, command);
    return {
      cwd,
      transcript: formatShellTranscript(command, output || history),
    };
  }

  const cleanedBody = decodeXmlEntities(rawBody)
    .replace(/^✅\s*\*\*shell::execute\*\*\s*/i, "")
    .replace(/<\/?shell[^>]*>/gi, "")
    .replace(/<\/?shell_history[^>]*>/gi, "")
    .trim();
  return {
    cwd,
    transcript: formatShellTranscript(command, cleanedBody) || "No shell output.",
  };
}

function formatShellTranscript(command: string, output: string): string {
  const prompt = command ? `$ ${command}` : "";
  const body = output.trim();
  return [prompt, body].filter(Boolean).join("\n\n");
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
