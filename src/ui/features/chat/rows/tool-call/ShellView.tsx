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
    <div className="lens-shell-transcript overflow-hidden rounded-md border border-border/40 bg-[#050505] text-[11px] text-zinc-200 shadow-inner">
      <div className="flex min-w-0 items-center gap-2 border-b border-white/10 bg-white/[0.03] px-2 py-1.5">
        <SquareTerminal className="size-3.5 shrink-0 text-zinc-400" />
        <span className="font-medium text-zinc-200">Shell</span>
        {shell.cwd && (
          <span
            className="min-w-0 truncate font-mono text-zinc-500"
            title={shell.cwd}
          >
            {shell.cwd}
          </span>
        )}
        <span
          className={`ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10px] ${
            chip.status === "error"
              ? "bg-red-500/15 text-red-300"
              : chip.status === "running"
                ? "bg-amber-400/15 text-amber-200"
                : "bg-emerald-400/10 text-emerald-200"
          }`}
        >
          {statusLabel}
        </span>
      </div>
      <pre className="m-0 max-h-72 min-w-0 max-w-full overflow-auto whitespace-pre-wrap break-words px-3 py-2 font-mono leading-5">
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
