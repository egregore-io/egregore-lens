// The rows of a step, the same in every version: the kind by its colour, what was
// done, what it touched and how it went. Detailed opens a row to what came back.
import { memo, useMemo, useState, type ReactNode } from "react";
import { FilePen, FileText, FolderOpen, Globe, Hexagon, Lightbulb, MessageCircle, NotebookText, Search, Terminal, Wrench } from "lucide-react";
import type { ToolCallChip } from "@/lib/types";
import { CopySign, CopyWord } from "@/ui/design/motion/CopyWords";
import { Swaps } from "@/ui/design/motion/Swaps";
import { formatDuration } from "@/ui/design/utils/duration";
import { openChatFileInRail } from "@/ui/workbench/routing/openChatFile";
import { NexusEnvelopeView, nexusEnvelopeOf, ToolImageThumbnail, toolImagePath } from "../rows/ToolCallRow";
import { DisclosureBody } from "../rows/tool-call/DisclosureBody";
import { toolOpenAction } from "../rows/tool-call/openActions";
import { RawView } from "../rows/tool-call/RawView";
import { parseShellRun } from "../rows/tool-call/ShellTerminal";
import type { ToolChipKind } from "../rows/tool-call/toolKinds";
import { stringifyResult } from "../rows/tool-call/values";
import { tryParseXml } from "../rows/tool-call/xml";
import { changeLines, stepText, type StepText } from "./stepWords";
import { InlineText } from "./tagCards";

const ICONS: Record<ToolChipKind, typeof Wrench> = {
  shell: Terminal, edit: FilePen, read: FileText, search: Search, web: Globe, notes: NotebookText, nexus: Hexagon, other: Wrench,
};

export const lasted = (ms: number) => formatDuration(ms, { inputUnit: "milliseconds", underMinute: "seconds" });

export function Lines({ lines }: { lines: NonNullable<StepText["lines"]> }) {
  return <><span className="lens-chat-added">+{lines.added}</span> <span className="lens-chat-removed">−{lines.removed}</span></>;
}

function Outcome({ chip, text }: { chip: ToolCallChip; text: StepText }) {
  const time = chip.durationMs && chip.durationMs >= 1000 ? lasted(chip.durationMs) : "";
  if (chip.status === "error") return <span className="lens-chat-step-end" data-failed="">failed{time ? ` after ${time}` : ""}</span>;
  if (chip.status === "stopped") return <span className="lens-chat-step-end">stopped{time ? ` after ${time}` : ""}</span>;
  if (chip.status === "unknown") return <span className="lens-chat-step-end">Result unavailable</span>;
  return <span className="lens-chat-step-end"><Swaps name={chip.status} way="fades" at="end">
    {chip.status === "running" ? <span>running</span> : <span>{text.lines ? <Lines lines={text.lines} /> : text.got || time}</span>}
  </Swaps></span>;
}

/** What a step touched: a file by its name, its folder fainter. */
function Where({ text, opens }: { text: StepText; opens: boolean }) {
  const [, folder = "", name = text.where] = (text.file && /((?:[^\\/]+[\\/]){0,3})([^\\/]*)$/.exec(text.where)) || [];
  const words = <><span className="lens-chat-step-folder">{folder}</span>{name}</>;
  if (opens && text.opens) {
    const path = text.opens;
    return <button type="button" className="lens-chat-step-where" title={`Open ${path}`} onClick={() => { openChatFileInRail(path); }}>{words}</button>;
  }
  return <code className="lens-chat-step-where" title={text.where}>{words}</code>;
}

/** `tagged`: with the kind of tool in a word at the end. Only Detailed says it; in Sleek the picture in front is enough. */
function StepLine({ chip, opens, tagged }: { chip: ToolCallChip; opens: boolean; tagged?: boolean }) {
  const text = stepText(chip);
  return <>
    <b>{text.verb}</b>
    {text.where ? <Where text={text} opens={opens} /> : null}
    <Outcome chip={chip} text={text} />
    {tagged && text.kind !== "other" ? <span className="lens-chat-step-tag">{text.kind}</span> : null}
  </>;
}

function StepIcon({ chip }: { chip: ToolCallChip }) {
  const Icon = chip.words ? MessageCircle : ICONS[stepText(chip).kind];
  return <Icon aria-hidden className="lens-chat-step-icon" />;
}

const Words = ({ chip }: { chip: ToolCallChip }) => <>
  <b>{chip.words!.title}</b>
  {chip.status === "error" ? <span className="lens-chat-step-end" data-failed="">did not work</span> : null}
</>;

/** A step as a plain row. It does not open; only a file it names does. */
export const Step = memo(function Step({ chip, children }: { chip: ToolCallChip; children?: ReactNode }) {
  return (
    <li className="lens-chat-step" data-kind={chip.words ? "words" : stepText(chip).kind} data-status={chip.status}>
      <StepIcon chip={chip} />
      <div className="lens-chat-step-row">{chip.words ? <Words chip={chip} /> : <StepLine chip={chip} opens />}</div>
      {chip.words?.text ? <div className="lens-chat-step-words"><InlineText text={chip.words.text} /></div> : null}
      {children}
    </li>
  );
});

/** Something the agent thought between its steps. */
export function StepNote({ rowId, children }: { rowId?: string; children: ReactNode }) {
  return (
    <li className="lens-chat-step" data-kind="thought">
      <Lightbulb aria-hidden className="lens-chat-step-icon" />
      <div className="lens-chat-step-note" data-chat-row-id={rowId}>{children}</div>
    </li>
  );
}

/** A step that opens to what it was asked and what came back. */
export const OpenStep = memo(function OpenStep({ chip, tagged, open, raw, onOpenChange, onRawChange }: {
  chip: ToolCallChip;
  tagged: boolean;
  open: boolean;
  raw: boolean;
  onOpenChange(id: string, open: boolean): void;
  onRawChange(id: string, raw: boolean): void;
}) {
  if (chip.words) return <Step chip={chip} />;
  const image = toolImagePath(chip);
  return (
    <li className="lens-chat-step" data-kind={stepText(chip).kind} data-status={chip.status}>
      <StepIcon chip={chip} />
      <button type="button" className="lens-chat-step-row" aria-expanded={open} onClick={() => onOpenChange(chip.id, !open)}>
        <StepLine chip={chip} opens={false} tagged={tagged} />
      </button>
      {image ? <ToolImageThumbnail path={image} /> : null}
      <DisclosureBody open={open}><StepOutput chip={chip} raw={raw} onRawChange={(next) => onRawChange(chip.id, next)} /></DisclosureBody>
    </li>
  );
});

function StepOutput({ chip, raw, onRawChange }: { chip: ToolCallChip; raw: boolean; onRawChange(raw: boolean): void }) {
  const [copied, setCopied] = useState(false);
  const response = chip.result == null ? null : stringifyResult(chip.result);
  const output = useMemo(() => outputOf(chip, response), [chip, response]);
  const envelope = nexusEnvelopeOf(chip);
  const change = chip.status === "error" ? null : changeLines(chip);
  const command = stepText(chip).kind === "shell" ? parseShellRun(chip).command : "";
  const openAction = toolOpenAction(chip, response ? tryParseXml(response) : null, response);
  const opens = stepText(chip).opens;
  const copy = command || output;
  return (
    <div className="lens-chat-output">
      <div className="lens-chat-output-tools">
        {openAction && !openAction.disabled ? <button type="button" className="lens-chat-quiet-button" onClick={openAction.run}><FolderOpen aria-hidden />{openAction.label}</button>
          : opens ? <button type="button" className="lens-chat-quiet-button" onClick={() => { openChatFileInRail(opens); }}><FolderOpen aria-hidden />Open file</button> : null}
        {copy && navigator.clipboard ? (
          <button type="button" className="lens-chat-quiet-button" onClick={() => {
            void navigator.clipboard.writeText(command && output ? `${command}\n\n${output}` : copy).then(() => setCopied(true), () => undefined);
          }}><CopySign copied={copied} /><CopyWord copied={copied} /></button>
        ) : null}
        <button type="button" className="lens-chat-quiet-button" aria-pressed={raw} title="The request and the answer as they came" onClick={() => onRawChange(!raw)}>Raw</button>
      </div>
      {raw ? <>
        {chip.rawArgs ? <pre className="lens-chat-raw">{chip.rawArgs}</pre> : null}
        <RawView chip={chip} rawResponse={response} error={chip.error} />
      </> : envelope ? <NexusEnvelopeView envelope={envelope} /> : (
        <pre className="lens-chat-output-text" data-failed={chip.status === "error" ? "" : undefined}>
          {command.includes("\n") || command.length > 60 ? <span className="lens-chat-output-command">{command}{"\n\n"}</span> : null}
          {change ? change.map((line, index) => (
            <span key={index} className={line.sign === "+" ? "lens-chat-added" : line.sign === "-" ? "lens-chat-removed" : undefined}>{line.sign} {line.text}{"\n"}</span>
          )) : chip.rawArgs ? `${chip.rawArgs}\n\n${output}` : output}
        </pre>
      )}
    </div>
  );
}

/** What came back, in words where nothing did. A failure keeps its own output. */
export function outputOf(chip: ToolCallChip, response = chip.result == null ? null : stringifyResult(chip.result)): string {
  const shown = response === null ? ""
    : stepText(chip).kind === "shell" && chip.status !== "running" ? parseShellRun({ ...chip, status: "done" }).output : response;
  const text = [chip.error, shown.trim() ? shown : ""].filter(Boolean).join("\n\n");
  if (text) return text;
  if (chip.status === "running") return "Running";
  if (chip.status === "stopped") return "Stopped.";
  if (chip.detailsOmitted) return "The details are loaded from the saved conversation when they are needed.";
  if (chip.status === "unknown") return "Result unavailable";
  return chip.status === "error" ? "It failed without saying why." : "No output.";
}
