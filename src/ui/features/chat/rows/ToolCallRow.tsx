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
      className="lens-tool-call-row u-min-w-0"
      data-auxiliary={isAuxiliaryTool ? "true" : "false"}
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
        className="lens-tool-row-header"
      >
        <Status />
        <span className="lens-tool-row-titles u-stack u-min-w-0 u-flex-1">
          <span className="lens-tool-row-summary u-truncate">
            {toolCallSummary(chip)}
          </span>
          <span className="lens-tool-row-name u-truncate">
            {chip.name}
            {xml ? ` · ${xml.tag}` : ""}
          </span>
        </span>
        <span className="lens-tool-row-meta u-row u-shrink-0">
          {chip.status === "done" ? (
            <span>
              done
              {chip.durationMs != null ? ` · ${chip.durationMs}ms` : ""}
            </span>
          ) : (
            <span className="lens-tool-row-status-label">{chip.status}</span>
          )}
        </span>
        <ChevronRight
          className="lens-tool-row-caret u-shrink-0"
          data-open={showBody ? "true" : "false"}
          data-disabled={canExpand ? "false" : "true"}
        />
      </Button>

      <DisclosureBody open={showBody}>
        <div className="lens-tool-row-body u-stack u-gap-2 u-p-2">
          {(!isNotesTool || isRaw) && (
            <div className="lens-tool-row-rawbar">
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
    return () => <Loader className="lens-tool-row-glyph lens-tool-spin u-shrink-0" />;
  }
  if (status === "error") {
    return () => <X className="lens-tool-row-glyph u-shrink-0" data-tone="error" />;
  }
  return () => <Check className="lens-tool-row-glyph u-shrink-0" />;
}

// The salient argument IS the row title (the reference design leads with
// "ls -1 ~/Projects", not "shell_execute"); the tool name demotes to the
// subtitle line.
function toolCallSummary(chip: ToolCallChip): string {
  for (const key of ["command", "path", "query", "operation", "action"]) {
    const value = chip.params[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return chip.name;
}
