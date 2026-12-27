import {
  memo,
  useEffect,
  useState,
} from "react";
import {
  ChevronDown,
  FilePen,
  FileText,
  Globe,
  Hexagon,
  Loader,
  NotebookText,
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
import { AssistantMarkdown } from "@/ui/features/chat/rendering/xmlRenderers";
import { DisclosureBody } from "./tool-call/DisclosureBody";
import { toolOpenAction, touchedFile } from "./tool-call/openActions";
import { RawView } from "./tool-call/RawView";
import { isPassiveReadTool, toolChipKind } from "./tool-call/toolKinds";
import type { ToolChipKind } from "./tool-call/toolKinds";
import { stableToolParamsKey, stringifyResult } from "./tool-call/values";
import { tryParseXml } from "./tool-call/xml";

// Inline tool-call row in the chat stream. One row per call — no
// expand/collapse ceremony. The status word is the options menu and every
// item acts in one step: "Raw payload" reveals the request/response inline,
// "Open file"/"Open note" jump straight to the touched artifact. Shell calls
// never reach this row — ToolCallGroupRow collapses them into ShellTerminal.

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
  const kind = toolChipKind(chip);
  const Status = statusGlyph(chip.status, kind);
  const imagePath = toolImagePath(chip);
  const envelope = kind === "nexus" ? nexusEnvelopeOf(chip) : null;
  const summary = toolCallSummary(chip);
  const rawResponse =
    chip.status === "done" || chip.result != null
      ? stringifyResult(chip.result)
      : null;
  const xml = rawResponse ? tryParseXml(rawResponse) : null;
  const paramsSettled = useToolParamsSettled(chip);
  const openAction = toolOpenAction(chip, xml, rawResponse);
  const file = touchedFile(chip);
  const canReveal =
    chip.status !== "running" || isPassiveReadTool(chip, xml) || paramsSettled;
  // The body opens for the raw payload — or, on nexus chips, the resolved
  // message envelope (who sent it, via what lane, the full body).
  const showBody = canReveal && isOpen && (isRaw || envelope != null);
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
    setOpen(false);
  };

  return (
    <div
      className="lens-tool-call-row u-min-w-0"
      data-auxiliary={isAuxiliaryTool ? "true" : "false"}
      data-kind={kind}
    >
      <div className="lens-tool-row-header u-row">
        <div
          className="lens-tool-row-expand u-row u-min-w-0 u-flex-1"
          data-clickable={envelope ? "true" : "false"}
          onClick={envelope ? () => { setRaw(false); setOpen(!isOpen || isRaw); } : undefined}
        >
          <Status />
          <span className="lens-tool-row-titles u-stack u-min-w-0 u-flex-1">
            {openAction && file && file === summary ? (
              <button type="button" className="lens-tool-row-summary lens-tool-row-file u-truncate" title={`Open ${file}`} onClick={openAction.run}>
                {file}
              </button>
            ) : (
              <span className="lens-tool-row-summary u-truncate">
                {summary ?? chip.name}
              </span>
            )}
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
        </div>
        <span className="lens-tool-row-kind-tag u-shrink-0">{kind}</span>
        {canReveal ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="lens-tool-row-raw-btn u-shrink-0"
            data-testid="tool-row-raw-payload-btn"
            aria-pressed={isRaw && showBody}
            title={isRaw && showBody ? "Hide raw payload" : "Show raw payload"}
            onClick={() => {
              if (isRaw && showBody) hideRaw();
              else revealRaw();
            }}
          >
            {isRaw && showBody ? "Hide raw" : "Raw payload"}
          </Button>
        ) : null}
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
              <span className="lens-tool-row-status-label">{chip.status === "unknown" ? "Result unavailable" : chip.status}</span>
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

      {/* A tool that touched an image shows WHAT it looked at — read through
          the tool-thumbnail bridge (internalized data URL; the attachment
          reader is root-scoped and rejects arbitrary tool paths). */}
      {imagePath ? <ToolImageThumbnail path={imagePath} /> : null}

      <DisclosureBody open={showBody}>
        <div className="lens-tool-row-body u-stack u-gap-2 u-p-2">
          {!isRaw && envelope ? (
            <NexusEnvelopeView envelope={envelope} />
          ) : (
            <RawView
              chip={chip}
              rawResponse={rawResponse}
              error={chip.error}
            />
          )}
        </div>
      </DisclosureBody>
    </div>
  );
}

/** A step that says what it did in words. Its command is not of interest. */
function ToolWordsRow({ chip }: { chip: ToolCallChip }) {
  const { title, text } = chip.words!;
  const Status = statusGlyph(chip.status, "other");
  return (
    <div className="lens-tool-call-row u-min-w-0" data-kind="comment">
      <div className="lens-tool-row-header u-row">
        <Status />
        <span className="lens-tool-row-titles u-stack u-min-w-0 u-flex-1">
          <span className="lens-tool-row-words">{title}{chip.status === "error" ? " · did not work" : ""}</span>
        </span>
      </div>
      {text ? <div className="lens-tool-row-said"><AssistantMarkdown content={text} /></div> : null}
    </div>
  );
}

export const ToolCallRow = memo(function ToolCallRow(props: Props) {
  return props.chip.words ? <ToolWordsRow chip={props.chip} /> : <ToolCallRowImpl {...props} />;
});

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
const KIND_GLYPHS: Record<ToolChipKind, typeof Wrench> = {
  shell: Terminal,
  edit: FilePen,
  read: FileText,
  search: Search,
  web: Globe,
  notes: NotebookText,
  nexus: Hexagon,
  other: Wrench,
};

function statusGlyph(status: ToolCallChip["status"], kind: ToolChipKind) {
  if (status === "running") {
    return () => <Loader className="lens-tool-row-glyph lens-tool-spin u-shrink-0" />;
  }
  if (status === "error") {
    return () => <X className="lens-tool-row-glyph u-shrink-0" data-tone="error" />;
  }
  const Glyph = KIND_GLYPHS[kind];
  return () => <Glyph className="lens-tool-row-glyph u-shrink-0" />;
}

// Thumbnail for an image a tool touched. Renders NOTHING until the data URL
// resolves and nothing at all on failure — never a broken-image glyph.
export function ToolImageThumbnail({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSrc(null);
    const bridge = typeof window !== "undefined" ? window.lensElectron : undefined;
    if (!bridge?.readToolImageThumbnail) return;
    bridge
      .readToolImageThumbnail(path)
      .then((dataUrl) => {
        if (!cancelled && dataUrl.startsWith("data:image/")) setSrc(dataUrl);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [path]);
  if (!src) return null;
  return (
    <div className="lens-tool-row-thumb">
      <img
        alt={path}
        title={path}
        className="lens-chat-user-media-thumb"
        loading="lazy"
        src={src}
      />
    </div>
  );
}

// The resolved bus message attached by the nexus plugin (params.nexusMessage)
// — renders as the O1 "envelope rows" open state: FROM / VIA / MSG / SENT.
export type NexusEnvelope = {
  id: string;
  from: string | null;
  scope: string | null;
  thread: string | null;
  body: string;
  createdAt: number | null;
  fanout: number | null;
};

export function nexusEnvelopeOf(chip: ToolCallChip): NexusEnvelope | null {
  const raw = chip.params.nexusMessage;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.body !== "string") {
    return null;
  }
  return {
    id: record.id,
    from: typeof record.from === "string" ? record.from : null,
    scope: typeof record.scope === "string" ? record.scope : null,
    thread: typeof record.thread === "string" ? record.thread : null,
    body: record.body,
    createdAt: typeof record.createdAt === "number" ? record.createdAt : null,
    fanout: typeof record.fanout === "number" ? record.fanout : null,
  };
}

export function NexusEnvelopeView({ envelope }: { envelope: NexusEnvelope }) {
  const initials = (envelope.from ?? "?").slice(0, 2).toUpperCase();
  const via = envelope.thread
    ? `# ${envelope.thread}`
    : envelope.scope === "dm"
      ? "DM"
      : envelope.scope ?? "bus";
  // Jump to the lane this message lives in — the nexus plugin listens and
  // opens it as a right-rail side chat (core stays plugin-agnostic).
  const laneTarget = envelope.thread ?? envelope.from;
  const openLane = laneTarget
    ? () =>
        window.dispatchEvent(
          new CustomEvent("lens:nexus-open-lane", {
            detail: {
              mode: envelope.thread ? "thread" : "dm",
              target: laneTarget,
            },
          }),
        )
    : undefined;
  const sent = [
    envelope.id.slice(0, 10),
    envelope.fanout != null ? `fanout ${envelope.fanout}` : null,
    envelope.createdAt != null
      ? new Date(envelope.createdAt).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <dl className="lens-tool-envelope">
      <dt>from</dt>
      <dd>
        <span className="lens-tool-envelope-person">
          <span className="lens-tool-envelope-dot">{initials}</span>
          {envelope.from ?? "?"}
          <button
            type="button"
            className="lens-tool-envelope-via lens-tool-envelope-lane-link"
            title={openLane ? "Open as side chat" : undefined}
            disabled={!openLane}
            onClick={openLane}
          >
            · {via}
          </button>
        </span>
      </dd>
      <dt>msg</dt>
      <dd className="lens-tool-envelope-msg">
        <AssistantMarkdown content={envelope.body} />
      </dd>
      <dt>sent</dt>
      <dd className="lens-tool-envelope-sent">{sent}</dd>
    </dl>
  );
}

// Any string param that IS a bare image path (no spaces — command lines that
// merely mention a .png don't count) makes the chip render a thumbnail.
const IMAGE_PATH_RE = /^\S+\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i;

export function toolImagePath(chip: ToolCallChip): string | null {
  for (const value of Object.values(chip.params)) {
    if (typeof value === "string" && IMAGE_PATH_RE.test(value.trim())) {
      return value.trim();
    }
  }
  return null;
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
