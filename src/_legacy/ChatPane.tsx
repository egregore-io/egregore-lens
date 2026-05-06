import { memo, useState, useRef, useEffect, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import "highlight.js/styles/github-dark.css";
import type { ChatStreamItem, ToolCallChip } from "../lib/types";
import { exportConversation } from "../lib/ipc";
import type { QueuedMessage, QueuePriority } from "../App";

interface Props {
  items: ChatStreamItem[];
  streaming: string;
  // Send a message. `priority` selects what happens when busy:
  //   - "now":   preempt current turn (cancel + send immediately)
  //   - "next":  jump to head of queue, fires after current tool loop
  //   - "later": append to queue tail (default)
  // Ignored when not busy (always sends immediately).
  onSend: (content: string, priority?: QueuePriority) => void;
  // Cancel the in-flight turn. While `busy` is true the Send button
  // toggles to a Stop button and clicks invoke this.
  onStop?: () => void;
  // True while a send_message turn is in flight on the backend (between
  // the kick-off and the matching turn_complete event). Drives the
  // Send → Stop toggle.
  busy?: boolean;
  connected: boolean;
  // True while a session restore is in flight (Python is rebuilding
  // the agent, replaying messages, etc.). Render an inline loading
  // state so the user sees the chat is reconstructing — without it,
  // the previous session's messages stay on screen for the duration
  // of the load and the click feels unresponsive.
  loadingSession?: boolean;
  // Optional human-readable label of the session being loaded, so the
  // loading state can show "Loading 'My session'…" instead of a bare
  // spinner. Falls back to "session" when omitted.
  loadingSessionLabel?: string;
  // Type-while-busy queue: messages the user submitted while a turn
  // was in flight, with their priority. Rendered as removable chips
  // above the input so the user can see what's about to send next.
  pendingMessages?: QueuedMessage[];
  // Drop a single queued message at the given index.
  onRemoveQueued?: (index: number) => void;
  // Drop the entire queue at once.
  onClearQueued?: () => void;
  // Flush the entire queue mid-loop. Routes every queued item through
  // backend inject_message("now") in order — they all land in the
  // current loop's next yield instead of waiting for the turn to end.
  // Only meaningful while a turn is in flight.
  onFlushQueuedNow?: () => void;
  // Slot rendered inside the composer's chrome row, immediately right
  // of the + attach button. Used for chips that "describe the call"
  // (model, scope) — Codex parity.
  composerInsideLeft?: ReactNode;
  // Slot rendered on the right of the chrome row, immediately left of
  // the send button. Used for chips related to the dispatch — stream
  // mode, subscription usage. Codex puts these here so they sit
  // adjacent to the action.
  composerInsideRight?: ReactNode;
}

export function ChatPane({
  items, streaming, onSend, onStop, busy = false, connected,
  loadingSession = false, loadingSessionLabel,
  pendingMessages = [], onRemoveQueued, onClearQueued, onFlushQueuedNow,
  composerInsideLeft, composerInsideRight,
}: Props) {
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

  const submit = (priority: QueuePriority = "later") => {
    if (!draft.trim() || !connected) return;
    onSend(draft.trim(), priority);
    setDraft("");
  };

  const [exportStatus, setExportStatus] = useState<{
    kind: "saved" | "error";
    text: string;
  } | null>(null);
  const handleExport = async () => {
    if (items.length === 0) return;
    const text = formatConversationAsText(items);
    const filename = `egregore-lens-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`;
    try {
      const result = await exportConversation(text, filename);
      // Trim home dir for readability — "~/Downloads/..." beats "/home/foo/Downloads/..."
      const home = result.path.match(/^\/home\/[^/]+|^\/Users\/[^/]+/)?.[0] ?? "";
      const display = home ? result.path.replace(home, "~") : result.path;
      setExportStatus({ kind: "saved", text: `saved to ${display}` });
    } catch (e) {
      console.error("export_conversation failed", e);
      setExportStatus({ kind: "error", text: `export failed: ${String(e)}` });
    }
    setTimeout(() => setExportStatus(null), 5000);
  };

  return (
    <div className="chat-pane">
      <div className="chat-toolbar">
        {exportStatus && (
          <span
            className={`cap chat-export-msg ${exportStatus.kind === "error" ? "is-err" : ""}`}
            title={exportStatus.text}
          >
            {exportStatus.text}
          </span>
        )}
        <button
          type="button"
          className="panel-icon-btn chat-export-btn"
          onClick={handleExport}
          disabled={items.length === 0}
          title="Export conversation as plain text"
          aria-label="Export conversation"
        >
          <DownloadIcon />
        </button>
      </div>
      <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
        {loadingSession ? (
          // Replaces the entire scroll body during a restore so the
          // previous session's messages don't linger on screen. We
          // intentionally don't render `items` here — they belong to
          // the outgoing session and would be misleading until the
          // incoming one's messages arrive via handleSessionSwitched.
          <div className="chat-empty chat-loading">
            <span className="chat-loading-spinner" aria-hidden="true">◐</span>
            <span className="cap">Loading {loadingSessionLabel || "session"}…</span>
          </div>
        ) : (
          <>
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

            {/* Pre-token "thinking" indicator. Shows when a turn is in
                flight but no streaming text has arrived yet — covers the
                gap between user submit and the first token (model latency,
                tool execution, etc.). Hides as soon as `streaming` has
                content, since the streaming row's cursor takes over. */}
            {busy && !streaming && <ThinkingDots />}
          </>
        )}
      </div>

      {/* Queued messages strip — rendered only when there's actually
          a queue. Each chip shows a priority badge, truncated preview,
          and an "x" to drop it. Clear-all is the escape hatch. */}
      {pendingMessages.length > 0 && (
        <div className="chat-queued-row" title="Messages waiting to send after current turn">
          <span className="chat-queued-label">
            queued ({pendingMessages.length}):
          </span>
          {pendingMessages.map((msg, i) => (
            <span
              key={msg.id}
              className="chat-queued-chip"
              title="Queued — fires after current turn completes."
            >
              <span className="chat-queued-text">
                {msg.content.length > 60 ? msg.content.slice(0, 57) + "…" : msg.content}
              </span>
              {onRemoveQueued && (
                <button
                  type="button"
                  className="chat-queued-remove"
                  onClick={() => onRemoveQueued(i)}
                  title="Remove from queue"
                >
                  ×
                </button>
              )}
            </span>
          ))}
          {/* Right-side actions: clear-all (always when ≥2) and Send
              Now (only while a turn is in flight). Send Now flushes
              every queued item via inject_message — the loop sees
              them all in its next yield rather than waiting for the
              turn to end. */}
          <div className="chat-queued-actions">
            {onClearQueued && pendingMessages.length > 1 && (
              <button
                type="button"
                className="chat-queued-clear"
                onClick={onClearQueued}
                title="Drop all queued messages"
              >
                clear
              </button>
            )}
            {onFlushQueuedNow && busy && (
              <button
                type="button"
                className="chat-queued-flush-now"
                onClick={onFlushQueuedNow}
                title="Send all queued items now — injects into the current tool loop"
              >
                send now
              </button>
            )}
          </div>
        </div>
      )}

      {/* Composer — chunky rounded card containing the textarea and a
          chrome row at the bottom. Codex parity: input on top, chrome
          (model · permissions · mic · send) inside the same surface.
          The `composerInside` slot is filled by App.tsx with the
          model id, API mode select, and subscription pill. */}
      <div className="chat-input-row">
        <div className="composer-surface">
          <textarea
            rows={2}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                // Default Enter while busy = "later" (queue at tail).
                // Shift+Enter = newline. Power-user Cmd/Ctrl+Enter for
                // "now" priority is a TODO once UX settles.
                submit("later");
              }
            }}
            placeholder={
              loadingSession ? "Loading session…" :
              !connected ? "Connecting…" :
              busy ? "Type to queue for after current turn…" :
              "Message Lens…"
            }
            // Stay editable when busy so the user can type ahead — the
            // submitted message lands in the queue (App-side) and
            // drains when the current turn finishes.
            disabled={!connected || loadingSession}
          />
          <div className="composer-chrome-row">
            <div className="composer-chrome-left">
              <button
                type="button"
                className="composer-chip composer-chip-icon"
                title="Attach (coming soon)"
                disabled
                aria-label="Attach"
              >
                +
              </button>
              {composerInsideLeft}
            </div>
            <div className="composer-chrome-right">
              {composerInsideRight}
              {busy ? (
                <>
                  <button
                    type="button"
                    onClick={() => submit("later")}
                    disabled={!connected || !draft.trim() || loadingSession}
                    className="chat-queue-btn"
                    title="Queue — fires after current turn completes"
                  >
                    Queue
                  </button>
                  <button
                    type="button"
                    className="chat-stop-btn composer-send"
                    onClick={onStop}
                    disabled={!onStop}
                    title="Stop the running turn"
                    aria-label="Stop"
                  >
                    ■
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="composer-send"
                  onClick={() => submit("later")}
                  disabled={!connected || !draft.trim() || loadingSession}
                  title="Send"
                  aria-label="Send"
                >
                  ↑
                </button>
              )}
            </div>
          </div>
        </div>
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

function ThinkingDots() {
  return (
    <div className="msg msg-assistant thinking-row">
      <span className="cap msg-role">assistant</span>
      <div className="msg-body">
        <span className="thinking-dots" aria-label="thinking">
          <span className="thinking-dot" />
          <span className="thinking-dot" />
          <span className="thinking-dot" />
        </span>
      </div>
    </div>
  );
}

function DownloadIcon() {
  return (
    <svg
      width="14" height="14" viewBox="0 0 16 16"
      fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2v9" />
      <path d="M4.5 7.5L8 11l3.5-3.5" />
      <path d="M3 13.5h10" />
    </svg>
  );
}

function formatConversationAsText(items: ChatStreamItem[]): string {
  // Plain-text dump: one block per item, separator between. Tool calls
  // include both the call payload and the response so the export
  // captures the full agent trace, not just the user-visible text.
  const blocks: string[] = [];
  for (const item of items) {
    if (item.kind === "message") {
      blocks.push(`[${item.role}]\n${item.content}`);
      continue;
    }
    const args = item.params && Object.keys(item.params).length > 0
      ? `\nargs:\n${JSON.stringify(item.params, null, 2)}`
      : "";
    const result = item.result !== undefined
      ? `\nresult:\n${stringifyResult(item.result)}`
      : "";
    const error = item.error ? `\nerror:\n${item.error}` : "";
    blocks.push(
      `[tool ${item.name} · ${item.status}]${args}${result}${error}`,
    );
  }
  return blocks.join("\n\n---\n\n") + "\n";
}
