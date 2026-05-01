import { memo, useState, useRef, useEffect } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import "highlight.js/styles/github-dark.css";
import type { ChatStreamItem, ToolCallChip } from "../lib/types";

interface Props {
  items: ChatStreamItem[];
  streaming: string;
  onSend: (content: string) => void;
  connected: boolean;
}

export function ChatPane({ items, streaming, onSend, connected }: Props) {
  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);
  // Stick-to-bottom only when the user is already at (or near) the
  // bottom. If they've scrolled up to read, don't yank the viewport
  // back down on every new chunk — that was the worst part of the old
  // chat behavior.
  const stickRef = useRef(true);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const threshold = 64;
    stickRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < threshold;
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [items, streaming]);

  const submit = () => {
    if (!draft.trim() || !connected) return;
    onSend(draft.trim());
    setDraft("");
  };

  return (
    <div className="chat-pane">
      <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
        {items.length === 0 && !streaming && (
          <div className="chat-empty">
            <span className="cap">New conversation</span>
            <p style={{ marginTop: "var(--s-3)" }}>
              {connected ? "Send a message to begin." : "Connecting to agent…"}
            </p>
          </div>
        )}

        {items.map((item) =>
          item.kind === "tool_call" ? (
            <ToolCallRow key={item.id} chip={item} />
          ) : (
            <MessageRow key={item.id} role={item.role} content={item.content} />
          ),
        )}

        {streaming && <MessageRow role="assistant" content={streaming} streaming />}
      </div>

      <div className="chat-input-row">
        <textarea
          rows={2}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={connected ? "Message…" : "Connecting…"}
          disabled={!connected}
        />
        <button onClick={submit} disabled={!connected || !draft.trim()}>
          Send
        </button>
      </div>
    </div>
  );
}

// Memoized so historical chips don't re-run XmlBlock + ReactMarkdown when a
// later message arrives. Without this, every streamed token forces every
// prior tool-call row to re-render — slow once the chat is long.
const ToolCallRow = memo(ToolCallRowImpl);
function ToolCallRowImpl({ chip }: { chip: ToolCallChip }) {
  // Renders as two sibling rows in the chat stream — same visual shape
  // as the user/assistant message rows, just with their own roles:
  //
  //   [TOOL CALL]      assistant invoked the tool with these args
  //   [TOOL RESPONSE]  what the LLM saw come back (rendered XML)
  //
  // The two-row split mirrors the model's actual exchange: an outgoing
  // tool_call message followed by an incoming role=tool message.
  const statusGlyph =
    chip.status === "running" ? "◐" : chip.status === "error" ? "✕" : "✓";
  const argsStr =
    chip.params && Object.keys(chip.params).length > 0
      ? JSON.stringify(chip.params, null, 2)
      : "";

  return (
    <>
      <div className={`msg msg-tool-call msg-tool-call-${chip.status}`}>
        <span className="cap msg-role">tool call</span>
        <div className="msg-body">
          <div className="toolcall-line mono">
            <span className="toolcall-glyph">{statusGlyph}</span>
            <span className="toolcall-name">{chip.name}</span>
            {chip.status === "done" && chip.durationMs != null && (
              <span className="toolcall-meta">{chip.durationMs}ms</span>
            )}
          </div>
          {argsStr && <pre className="toolcall-args mono">{argsStr}</pre>}
        </div>
      </div>

      {chip.status !== "running" && (
        <div className={`msg msg-tool-response msg-tool-response-${chip.status}`}>
          <span className="cap msg-role">tool response</span>
          <div className="msg-body">
            {chip.status === "error" ? (
              <pre className="toolresp-error mono">{chip.error ?? "error"}</pre>
            ) : (
              <XmlBlock body={stringifyResult(chip.result)} />
            )}
          </div>
        </div>
      )}
    </>
  );
}

// Render the LLM-shaped XML response. By default we hide the XML tag
// wrapper (`<scaffold_result …>` and `</…>`) and show only the body —
// that's the actual signal the user wants to read. Click the header
// chevron to reveal the full XML envelope (tag name, attributes,
// closing tag) — useful when debugging what exactly the LLM saw.
function XmlBlock({ body }: { body: string }) {
  const [showXml, setShowXml] = useState(false);
  const parsed = parseXmlBlock(body);
  if (!parsed) {
    return <pre className="toolresp-pre mono">{body}</pre>;
  }
  return (
    <div className="xmlblock">
      <button
        className="xmlblock-toggle"
        onClick={() => setShowXml((s) => !s)}
        title={showXml ? "Hide XML envelope" : "Show XML envelope"}
      >
        <span className="xmlblock-toggle-icon">{showXml ? "▾" : "▸"}</span>
        <span className="xmlblock-toggle-label cap">
          {parsed.tag}
        </span>
      </button>

      {showXml && (
        <div className="xmlblock-tag-open mono">
          <span className="xmlblock-bracket">&lt;</span>
          <span className="xmlblock-name">{parsed.tag}</span>
          {parsed.attrs.map((a) => (
            <span key={a.key} className="xmlblock-attr">
              {" "}
              <span className="xmlblock-attr-key">{a.key}</span>
              <span className="xmlblock-eq">=</span>
              <span className="xmlblock-attr-val">"{a.value}"</span>
            </span>
          ))}
          <span className="xmlblock-bracket">&gt;</span>
        </div>
      )}

      <div className="xmlblock-body markdown-body">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[rehypeHighlight]}
        >
          {parsed.body}
        </ReactMarkdown>
      </div>

      {showXml && (
        <div className="xmlblock-tag-close mono">
          <span className="xmlblock-bracket">&lt;/</span>
          <span className="xmlblock-name">{parsed.tag}</span>
          <span className="xmlblock-bracket">&gt;</span>
        </div>
      )}
    </div>
  );
}

function parseXmlBlock(text: string): {
  tag: string;
  attrs: { key: string; value: string }[];
  body: string;
} | null {
  // Match `<tag attr="..." ...>BODY</tag>` — the shape backend emits
  // for rendered scaffold results. Handles a single top-level tag.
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

function stringifyResult(result: unknown): string {
  if (result == null) return "null";
  if (typeof result === "string") return result;
  try {
    return JSON.stringify(result, null, 2);
  } catch {
    return String(result);
  }
}

// Memoized so settled messages don't re-parse markdown + re-highlight on
// every streamed token. The streaming row mounts with role+content
// changing on each token (no memoization win there) — that's expected and
// only affects the one row.
const MessageRow = memo(MessageRowImpl);
function MessageRowImpl({
  role,
  content,
  streaming,
}: {
  role: string;
  content: string;
  streaming?: boolean;
}) {
  return (
    <div className={`msg msg-${role}`}>
      <span className="cap msg-role">{role}</span>
      <div className="msg-body markdown-body">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[rehypeHighlight]}
        >
          {content}
        </ReactMarkdown>
        {streaming && <span className="cursor">▍</span>}
      </div>
    </div>
  );
}
