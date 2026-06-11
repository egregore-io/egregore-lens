import {
  memo,
  useEffect,
  useState,
} from "react";
import {
  Check,
  ChevronDown,
  FileText,
  Loader,
  Search,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/design/primitives";
import type { ToolCallChip } from "@/lib/types";
import { DisclosureBody } from "./tool-call/DisclosureBody";
import { FriendlyView } from "./tool-call/FriendlyView";
import { RawView } from "./tool-call/RawView";
import { isPassiveReadTool } from "./tool-call/toolKinds";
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
  const Status = statusGlyph(chip.status, chip);
  const summary = toolCallSummary(chip);
  const rawResponse =
    chip.status === "done" || chip.result != null
      ? stringifyResult(chip.result)
      : null;
  const xml = rawResponse ? tryParseXml(rawResponse) : null;
  const paramsSettled = useToolParamsSettled(chip);
  const canExpand =
    chip.status !== "running" || isPassiveReadTool(chip, xml) || paramsSettled;
  const showBody = canExpand && isOpen;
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
      <div className="lens-tool-row-header u-row">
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
          className="lens-tool-row-expand u-row u-min-w-0 u-flex-1"
        >
          <Status />
          <span className="lens-tool-row-titles u-stack u-min-w-0 u-flex-1">
            <span className="lens-tool-row-summary u-truncate">
              {summary ?? chip.name}
            </span>
            {/* Subtitle only when it adds information — a plain op call
                (no salient arg) is a single line, not the name twice. */}
            {summary || xml || chip.durationMs != null ? (
              <span className="lens-tool-row-name u-truncate">
                {summary ? chip.name : ""}
                {xml ? `${summary ? " · " : ""}${xml.tag}` : ""}
                {chip.durationMs != null
                  ? `${summary || xml ? " · " : ""}${Math.round(chip.durationMs)}ms`
                  : ""}
              </span>
            ) : null}
          </span>
        </Button>
        {/* The status word IS the options menu (parallax pattern): view
            choices live here, not in a redundant toolbar inside the body. */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="lens-tool-row-meta u-row u-shrink-0"
            >
              <span className="lens-tool-row-status-label">{chip.status}</span>
              <ChevronDown className="lens-tool-row-caret u-shrink-0" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onSelect={() => {
                setOpen(!showBody);
              }}
            >
              {showBody ? "Collapse" : "Expand"}
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => {
                setRaw(!isRaw);
                setOpen(true);
              }}
            >
              {isRaw ? "Hide raw payload" : "Raw payload"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <DisclosureBody open={showBody}>
        <div className="lens-tool-row-body u-stack u-gap-2 u-p-2">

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

// Kind icon leads (parallax pattern): the glyph says WHAT ran; the status
// word on the right says how it went. Running/error still override so live
// state stays visible at a glance.
function statusGlyph(status: ToolCallChip["status"], chip?: ToolCallChip) {
  if (status === "running") {
    return () => <Loader className="lens-tool-row-glyph lens-tool-spin u-shrink-0" />;
  }
  if (status === "error") {
    return () => <X className="lens-tool-row-glyph u-shrink-0" data-tone="error" />;
  }
  if (chip) {
    const name = chip.name.toLowerCase();
    if (name.includes("shell") || typeof chip.params.command === "string") {
      return () => <Terminal className="lens-tool-row-glyph u-shrink-0" />;
    }
    if (name.includes("file") || typeof chip.params.path === "string") {
      return () => <FileText className="lens-tool-row-glyph u-shrink-0" />;
    }
    if (name.includes("search") || typeof chip.params.query === "string") {
      return () => <Search className="lens-tool-row-glyph u-shrink-0" />;
    }
    if (!name.includes("internal_notes")) {
      return () => <Wrench className="lens-tool-row-glyph u-shrink-0" />;
    }
  }
  return () => <Check className="lens-tool-row-glyph u-shrink-0" />;
}

// The salient argument IS the row title (the reference design leads with
// "ls -1 ~/Projects", not "shell_execute"); the tool name demotes to the
// subtitle line. Null when the call has no salient arg — those rows render
// a single line (the name once), not the name twice.
function toolCallSummary(chip: ToolCallChip): string | null {
  for (const key of ["command", "path", "query", "operation", "action"]) {
    const value = chip.params[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}
