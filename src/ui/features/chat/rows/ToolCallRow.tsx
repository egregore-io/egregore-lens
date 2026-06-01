import {
  memo,
  useEffect,
  useState,
} from "react";
import {
  Check,
  ChevronRight,
  Loader,
  X,
} from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { ToolCallChip } from "@/lib/types";
import { DisclosureBody } from "./tool-call/DisclosureBody";
import { FriendlyView } from "./tool-call/FriendlyView";
import { RawView } from "./tool-call/RawView";
import { RawViewMenu } from "./tool-call/RawViewMenu";
import { isInternalNotesTool, isPassiveReadTool } from "./tool-call/toolKinds";
import { stableToolParamsKey, stringifyResult } from "./tool-call/values";
import { tryParseXml } from "./tool-call/xml";

// Inline tool-call row in the chat stream. Three layers:
//   header  — name · status · duration · expand caret
//   friendly — tool-specific output, e.g. shell transcript
//   raw     — raw call args + raw response string, verbatim
//
// Operations (scaffold @operation methods) return XML-shaped strings —
// raw view exposes the full envelope for when something looks off.

interface Props {
  chip: ToolCallChip;
  open?: boolean;
  raw?: boolean;
  onOpenChange?: (open: boolean) => void;
  onRawChange?: (raw: boolean) => void;
}

function ToolCallRowImpl({
  chip,
  onOpenChange,
  onRawChange,
  open,
  raw,
}: Props) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const [uncontrolledRaw, setUncontrolledRaw] = useState(false);
  const isOpen = open ?? uncontrolledOpen;
  const isRaw = raw ?? uncontrolledRaw;
  const isAuxiliaryTool = chip.rowSource === "auxiliary_pact";
  const Status = statusGlyph(chip.status);
  const rawResponse =
    chip.status === "done" || chip.result != null
      ? stringifyResult(chip.result)
      : null;
  const xml = rawResponse ? tryParseXml(rawResponse) : null;
  const paramsSettled = useToolParamsSettled(chip);
  const canExpand =
    chip.status !== "running" || isPassiveReadTool(chip, xml) || paramsSettled;
  const showBody = canExpand && isOpen;
  const isNotesTool = isInternalNotesTool(chip, xml);
  const setOpen = (nextOpen: boolean) => {
    if (!canExpand) return;
    if (onOpenChange) onOpenChange(nextOpen);
    else setUncontrolledOpen(nextOpen);
  };
  const setRaw = (nextRaw: boolean) => {
    if (onRawChange) onRawChange(nextRaw);
    else setUncontrolledRaw(nextRaw);
  };

  return (
    <div
      className={`lens-tool-call-row min-w-0 rounded border text-xs ${
        isAuxiliaryTool
          ? "border-sky-400/35 bg-sky-400/[0.055] text-sky-100/75 shadow-[0_0_18px_rgba(56,189,248,0.08)]"
          : "border-border/40 bg-muted/20 text-muted-foreground"
      }`}
    >
      <Button
        type="button"
        disabled={!canExpand}
        variant="ghost"
        size="xs"
        onClick={() => setOpen(!isOpen)}
        title={
          canExpand
            ? undefined
            : "Details will be available once the tool parameters settle."
        }
        className={`flex w-full min-w-0 items-center gap-1.5 px-2 py-1 text-left focus:outline-none focus-visible:ring-1 disabled:cursor-default ${
          canExpand
            ? isAuxiliaryTool
              ? "hover:bg-sky-400/10 focus-visible:ring-sky-400/50"
              : "hover:bg-muted/40 focus-visible:ring-border/70"
            : "opacity-80"
        }`}
      >
        <ChevronRight
          className={`size-3 shrink-0 transition-transform ${
            showBody ? "rotate-90" : ""
          } ${canExpand ? "" : "opacity-25"}`}
        />
        <Status />
        <span
          className={`min-w-0 truncate font-mono text-[11px] ${
            isAuxiliaryTool ? "text-sky-100" : "text-foreground/80"
          }`}
        >
          {chip.name}
        </span>
        {xml && (
          <span
            className={`shrink-0 rounded px-1 py-0 font-mono text-[10px] ${
              isAuxiliaryTool
                ? "bg-sky-400/10 text-sky-200/75"
                : "bg-secondary/60 text-muted-foreground"
            }`}
          >
            {xml.tag}
          </span>
        )}
        <span
          className={`ml-auto flex shrink-0 items-center gap-1.5 text-[10px] ${
            isAuxiliaryTool ? "text-sky-200/65" : "text-muted-foreground"
          }`}
        >
          {chip.status === "done" && chip.durationMs != null && (
            <span>{chip.durationMs}ms</span>
          )}
          {chip.status !== "done" && (
            <span className="capitalize">{chip.status}</span>
          )}
        </span>
      </Button>

      <DisclosureBody open={showBody}>
        <div
          className={`flex min-w-0 flex-col gap-2 border-t px-2 py-2 ${
            isAuxiliaryTool ? "border-sky-400/25" : "border-border/40"
          }`}
        >
          {(!isNotesTool || isRaw) && (
            <div className="flex justify-end">
              <RawViewMenu isRaw={isRaw} onRawChange={setRaw} />
            </div>
          )}

          {isRaw && (
            <RawView
              chip={chip}
              rawResponse={rawResponse}
              error={chip.error}
            />
          )}
          {!isRaw && (
            <FriendlyView
              chip={chip}
              rawResponse={rawResponse}
              xml={xml}
              onRawRequest={() => setRaw(true)}
            />
          )}
        </div>
      </DisclosureBody>
    </div>
  );
}

export const ToolCallRow = memo(ToolCallRowImpl);

const TOOL_PARAM_SETTLE_MS = 350;

function useToolParamsSettled(chip: ToolCallChip): boolean {
  const paramsSignature = stableToolParamsKey(chip.params);
  const [state, setState] = useState(() => ({
    chipId: chip.id,
    settled: chip.status !== "running",
  }));
  const settled = state.chipId === chip.id ? state.settled : chip.status !== "running";

  useEffect(() => {
    if (chip.status !== "running") {
      setState({ chipId: chip.id, settled: true });
      return;
    }
    if (settled) return;
    setState({ chipId: chip.id, settled: false });
    const timer = window.setTimeout(() => {
      setState({ chipId: chip.id, settled: true });
    }, TOOL_PARAM_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [chip.id, chip.status, paramsSignature, settled]);

  return settled;
}

function statusGlyph(status: ToolCallChip["status"]) {
  if (status === "running") {
    return () => <Loader className="size-3 shrink-0 animate-spin text-muted-foreground" />;
  }
  if (status === "error") {
    return () => <X className="size-3 shrink-0 text-destructive" />;
  }
  return () => <Check className="size-3 shrink-0 text-muted-foreground" />;
}
