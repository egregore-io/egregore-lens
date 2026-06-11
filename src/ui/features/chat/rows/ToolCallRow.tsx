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
import { toolOpenAction } from "./tool-call/openActions";
import { RawView } from "./tool-call/RawView";
import { ShellView } from "./tool-call/ShellView";
import { isPassiveReadTool, isShellTool } from "./tool-call/toolKinds";
import { stableToolParamsKey, stringifyResult } from "./tool-call/values";
import { tryParseXml } from "./tool-call/xml";

// Inline tool-call row in the chat stream. One row per call — no
// expand/collapse ceremony. The status word is the options menu and every
// item acts in one step: "Raw payload" reveals the request/response inline,
// "Open file"/"Open note" jump straight to the touched artifact. Shell calls
// keep their one-click transcript on the row itself.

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
  const shell = isShellTool(chip);
  const openAction = toolOpenAction(chip, xml, rawResponse);
  const canReveal =
    chip.status !== "running" || isPassiveReadTool(chip, xml) || paramsSettled;
  // Only shell rows have a non-raw body (the transcript); every other row
  // shows a body solely while the raw payload is revealed.
  const showBody = canReveal && isOpen && (shell || isRaw);
  const setOpen = (nextOpen: boolean) => {
    if (!canReveal) return;
    if (onOpenChange) onOpenChange(nextOpen);
    else setUncontrolledOpen(nextOpen);
  };
  const setRaw = (nextRaw: boolean) => {
    if (onRawChange) onRawChange(nextRaw);
    else setUncontrolledRaw(nextRaw);
  };
  const revealRaw = () => {
    setRaw(true);
    setOpen(true);
  };
  const hideRaw = () => {
    setRaw(false);
    if (!shell) setOpen(false);
  };

  const titles = (
    <>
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
    </>
  );

  return (
    <div
      className="lens-tool-call-row u-min-w-0"
      data-auxiliary={isAuxiliaryTool ? "true" : "false"}
    >
      <div className="lens-tool-row-header u-row">
        {shell ? (
          <Button
            type="button"
            disabled={!canReveal}
            variant="ghost"
            size="xs"
            onClick={() => setOpen(!isOpen)}
            title={
              canReveal
                ? undefined
                : "The transcript will be available once the command settles."
            }
            className="lens-tool-row-expand u-row u-min-w-0 u-flex-1"
          >
            {titles}
          </Button>
        ) : (
          <div className="lens-tool-row-expand u-row u-min-w-0 u-flex-1">
            {titles}
          </div>
        )}
        {/* The status word IS the options menu (parallax pattern); every
            item acts immediately — nothing needs a second click. */}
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
            {openAction ? (
              <DropdownMenuItem
                disabled={openAction.disabled}
                onSelect={openAction.run}
              >
                {openAction.label}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem
              disabled={!canReveal}
              onSelect={() => {
                if (isRaw && showBody) hideRaw();
                else revealRaw();
              }}
            >
              {isRaw && showBody ? "Hide raw payload" : "Raw payload"}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <DisclosureBody open={showBody}>
        <div className="lens-tool-row-body u-stack u-gap-2 u-p-2">
          {isRaw ? (
            <RawView
              chip={chip}
              rawResponse={rawResponse}
              error={chip.error}
            />
          ) : (
            <ShellView chip={chip} rawResponse={rawResponse} xml={xml} />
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
