import { memo, useState } from "react";
import { Bug, Check, ChevronRight, Loader, X } from "lucide-react";
import type { ToolCallChip } from "@/lib/types";
import { PretextText } from "@/components/PretextText";

// Inline tool-call row in the chat stream. Three layers:
//   header  — name · status · duration · expand caret
//   formatted (default expanded view) — call args + parsed response body
//   debug   — raw call args + raw response string, verbatim
//
// Operations (scaffold @operation methods) return XML-shaped strings —
// formatted view extracts the body so the user reads the actual signal;
// debug view exposes the full envelope for when something looks off.

interface Props {
  chip: ToolCallChip;
}

function ToolCallRowImpl({ chip }: Props) {
  const [open, setOpen] = useState(false);
  const [debug, setDebug] = useState(false);
  const Status = statusGlyph(chip.status);
  const argsStr = paramsAsString(chip.params);
  const rawResponse =
    chip.status === "done" ? stringifyResult(chip.result) : null;
  const xml = rawResponse ? tryParseXml(rawResponse) : null;

  return (
    <div className="min-w-0 rounded-md border border-border/60 bg-card/40 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full min-w-0 items-center gap-2 px-2.5 py-1.5 text-left hover:bg-accent/40"
      >
        <ChevronRight
          className={`size-3 shrink-0 text-muted-foreground transition-transform ${
            open ? "rotate-90" : ""
          }`}
        />
        <Status />
        <span className="min-w-0 truncate font-mono text-foreground">
          {chip.name}
        </span>
        {xml && (
          <span className="shrink-0 rounded bg-secondary px-1 py-0 font-mono text-[10px] text-muted-foreground">
            {xml.tag}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-2 text-[10px] text-muted-foreground">
          {chip.status === "done" && chip.durationMs != null && (
            <span>{chip.durationMs}ms</span>
          )}
          <span className="uppercase tracking-wide">{chip.status}</span>
        </span>
      </button>

      {open && (
        <div className="flex min-w-0 flex-col gap-2 border-t border-border/60 px-2.5 py-2">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setDebug((d) => !d)}
              title="Toggle raw call/response view"
              aria-pressed={debug}
              className={`flex h-5 items-center gap-1 rounded px-1.5 text-[10px] uppercase tracking-wider hover:bg-accent ${
                debug
                  ? "bg-secondary text-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Bug className="size-3" />
              <span>Debug</span>
            </button>
          </div>

          {debug ? (
            <DebugView
              params={chip.params}
              rawResponse={rawResponse}
              error={chip.error}
            />
          ) : (
            <FormattedView
              argsStr={argsStr}
              status={chip.status}
              error={chip.error}
              xml={xml}
              rawResponse={rawResponse}
            />
          )}
        </div>
      )}
    </div>
  );
}

export const ToolCallRow = memo(ToolCallRowImpl);

function FormattedView({
  argsStr,
  status,
  error,
  xml,
  rawResponse,
}: {
  argsStr: string;
  status: ToolCallChip["status"];
  error?: string;
  xml: ParsedXml | null;
  rawResponse: string | null;
}) {
  return (
    <>
      {argsStr && (
        <Section label="call">
          <CodeBlock>{argsStr}</CodeBlock>
        </Section>
      )}

      {status === "error" && (
        <Section label="error">
          <CodeBlock tone="destructive">{error ?? "error"}</CodeBlock>
        </Section>
      )}

      {status === "done" && (
        <Section label="response">
          {xml ? (
            <XmlBlock parsed={xml} />
          ) : (
            <CodeBlock>{rawResponse ?? ""}</CodeBlock>
          )}
        </Section>
      )}
    </>
  );
}

function DebugView({
  params,
  rawResponse,
  error,
}: {
  params: Record<string, unknown>;
  rawResponse: string | null;
  error?: string;
}) {
  return (
    <>
      <Section label="raw call">
        <CodeBlock>{paramsAsString(params) || "{}"}</CodeBlock>
      </Section>
      {error && (
        <Section label="raw error">
          <CodeBlock tone="destructive">{error}</CodeBlock>
        </Section>
      )}
      {rawResponse !== null && (
        <Section label="raw response">
          <CodeBlock>{rawResponse}</CodeBlock>
        </Section>
      )}
    </>
  );
}

function Section({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-[10px] uppercase tracking-wider text-muted-foreground">
        {label}
      </span>
      {children}
    </div>
  );
}

function CodeBlock({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone?: "destructive";
}) {
  const colorCls =
    tone === "destructive"
      ? "border border-destructive/40 bg-destructive/10 text-destructive"
      : "bg-background/50";
  return (
    <PretextText
      as="pre"
      mode="wrap"
      className={`m-0 min-w-0 max-w-full whitespace-pre-wrap break-normal rounded p-2 font-mono text-[11px] leading-snug ${colorCls}`}
    >
      {children}
    </PretextText>
  );
}

function statusGlyph(status: ToolCallChip["status"]) {
  if (status === "running") {
    return () => <Loader className="size-3 shrink-0 animate-spin text-muted-foreground" />;
  }
  if (status === "error") {
    return () => <X className="size-3 shrink-0 text-destructive" />;
  }
  return () => <Check className="size-3 shrink-0 text-emerald-400" />;
}

function paramsAsString(params: Record<string, unknown>): string {
  if (!params || Object.keys(params).length === 0) return "";
  try {
    return JSON.stringify(params, null, 2);
  } catch {
    return String(params);
  }
}

function stringifyResult(result: unknown): string {
  if (result == null) return "null";
  if (typeof result === "string") return result;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

interface ParsedXml {
  tag: string;
  attrs: { key: string; value: string }[];
  body: string;
}

// Match `<tag attr="..." ...>BODY</tag>` — the shape the LLM sees for
// rendered scaffold @operation results. Single top-level tag only.
function tryParseXml(text: string): ParsedXml | null {
  const m = text.trim().match(/^<([a-zA-Z_][\w-]*)\s*([^>]*?)>([\s\S]*)<\/\1>\s*$/);
  if (!m) return null;
  const [, tag, attrsRaw, body] = m;
  const attrs: { key: string; value: string }[] = [];
  const attrRe = /([a-zA-Z_][\w-]*)\s*=\s*"([^"]*)"/g;
  let am: RegExpExecArray | null;
  while ((am = attrRe.exec(attrsRaw)) !== null) {
    attrs.push({ key: am[1], value: am[2] });
  }
  return { tag, attrs, body: body.trim() };
}

// Renders the operation's XML body as preformatted text — the body is
// usually nested XML / structured output, not markdown, so passing it
// through markdown renders nothing useful and breaks line wrapping.
// Click the chevron to reveal the open/close envelope tags + attrs.
function XmlBlock({ parsed }: { parsed: ParsedXml }) {
  const [showEnvelope, setShowEnvelope] = useState(false);
  return (
    <div className="min-w-0 rounded bg-background/50 p-2 text-[11px]">
      <button
        type="button"
        onClick={() => setShowEnvelope((s) => !s)}
        title={showEnvelope ? "Hide XML envelope" : "Show XML envelope"}
        className="mb-1 flex flex-wrap items-center gap-1 text-[10px] uppercase tracking-wider text-muted-foreground hover:text-foreground"
      >
        <ChevronRight
          className={`size-3 transition-transform ${showEnvelope ? "rotate-90" : ""}`}
        />
        <span>{parsed.tag}</span>
        {parsed.attrs.map((a) => (
          <span key={a.key} className="font-mono normal-case tracking-normal">
            <span className="text-muted-foreground">{a.key}</span>
            <span className="text-muted-foreground/60">=</span>
            <span className="text-foreground">"{a.value}"</span>
          </span>
        ))}
      </button>

      {showEnvelope && (
        <div className="mb-1 break-all font-mono text-muted-foreground">
          {`<${parsed.tag}${parsed.attrs.map((a) => ` ${a.key}="${a.value}"`).join("")}>`}
        </div>
      )}

      <PretextText
        as="pre"
        mode="wrap"
        className="m-0 min-w-0 max-w-full whitespace-pre-wrap break-normal font-mono text-[11px] leading-snug"
      >
        {parsed.body}
      </PretextText>

      {showEnvelope && (
        <div className="mt-1 break-all font-mono text-muted-foreground">
          {`</${parsed.tag}>`}
        </div>
      )}
    </div>
  );
}
