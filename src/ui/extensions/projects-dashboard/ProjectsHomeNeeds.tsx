import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  Archive,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  CornerUpLeft,
  Diamond,
  Download,
  MessageSquare,
  PanelRightOpen,
  Send,
  Ticket,
  X,
} from "lucide-react";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { CommentEntryView } from "@/ports/comments/CommentsPort";
import { Identicon } from "@/ui/design/primitives/display";
import { currentActionItemsVisit, formatWaited } from "@/ui/extensions/host";
import {
  changeNeedTicket,
  deferNeedWrite,
  readNeedReceipts,
  recordDecision,
  recordNeed,
  subscribeNeedReceipts,
  type ProjectsHomeNeed,
} from "./ProjectsHomeNeedsModel";
import { ProjectsHomeProjectMark } from "./ProjectsHomeCards";
import "./ProjectsHomeNeeds.css";

export { buildProjectsHomeNeeds, type ProjectsHomeNeed } from "./ProjectsHomeNeedsModel";
export type { ProjectsHomeArchivePrompt } from "./ProjectsHomeCardsModel";

function useNeedReceipts() {
  const all = useSyncExternalStore(subscribeNeedReceipts, readNeedReceipts, readNeedReceipts);
  const visit = currentActionItemsVisit();
  return useMemo(() => all.filter((receipt) => receipt.visit === visit), [all, visit]);
}

export function usePendingProjectsHomeKeys(): ReadonlySet<string> {
  const receipts = useNeedReceipts();
  return useMemo(() => new Set(receipts.map((receipt) => receipt.row.key)), [receipts]);
}

type Scope = "queue" | "card";
type NeedsContext = {
  rows: readonly ProjectsHomeNeed[];
  receipts: ReturnType<typeof readNeedReceipts>;
  open: string | null;
  toggle: (id: string, scope: Scope) => void;
  side: (key: string) => void;
};
const Context = createContext<NeedsContext | null>(null);
const useNeeds = () => {
  const context = useContext(Context);
  if (!context) throw new Error("Projects Center needs its queue provider.");
  return context;
};

export function ProjectsHomeNeedsProvider({
  rows,
  onOpenItem,
  onExpand,
  resetKey,
  children,
}: {
  rows: readonly ProjectsHomeNeed[];
  onOpenItem: (key: string) => void;
  onExpand?: (scope: Scope) => void;
  resetKey?: string | null;
  children: ReactNode;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const lastReset = useRef(resetKey);
  const receipts = useNeedReceipts();
  useEffect(() => {
    if (lastReset.current !== resetKey) {
      // Opening a queue row also closes the card. Keep that newly opened queue row.
      if (resetKey || !open?.startsWith("queue/")) setOpen(null);
      lastReset.current = resetKey;
    }
  }, [resetKey, open]);
  const toggle = (id: string, scope: Scope) => {
    if (id !== open) onExpand?.(scope);
    setOpen(id === open ? null : id);
  };
  return (
    <Context.Provider
      value={{
        rows,
        receipts,
        open,
        toggle,
        side: (key) => {
          setOpen(null);
          onOpenItem(key);
        },
      }}
    >
      {children}
    </Context.Provider>
  );
}

const marks = {
  ticket: Ticket,
  install: Download,
  decision: Diamond,
  discussion: MessageSquare,
  archive: Archive,
};
function ProjectMark({ row }: { row: ProjectsHomeNeed }) {
  return <ProjectsHomeProjectMark project={row.project} />;
}
function NeedReceipt({ receipt }: { receipt: NeedsContext["receipts"][number] }) {
  return (
    <div className="ph-need-receipt">
      <Check aria-hidden="true" />
      <ProjectMark row={receipt.row} />
      <span role="status">
        {receipt.row.ref || receipt.row.title} · {receipt.label}
      </span>
      {receipt.undo && (
        <button type="button" className="ph-need-undo" onClick={() => void receipt.undo?.()}>
          Undo
        </button>
      )}
    </div>
  );
}
function NeedRow({ row, scope }: { row: ProjectsHomeNeed; scope: Scope }) {
  const ctx = useNeeds();
  const receipt = ctx.receipts.find((entry) => entry.row.key === row.key);
  const key = scope + "/" + row.key;
  const expanded = ctx.open === key;
  const Mark = marks[row.body.kind];
  const regionId = useId();
  const toggleRef = useRef<HTMLButtonElement>(null);
  if (receipt)
    return (
      <li>
        <NeedReceipt receipt={receipt} />
      </li>
    );
  return (
    <li
      className="ph-need-item"
      data-open={expanded}
      onKeyDown={(event) => {
        if (expanded && event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          ctx.toggle(key, scope);
          toggleRef.current?.focus();
        }
      }}
    >
      <div className="ph-need-head">
        <button
          ref={toggleRef}
          type="button"
          className="ph-need-toggle"
          aria-label={row.project.name + ", " + row.title}
          aria-expanded={expanded}
          aria-controls={expanded ? regionId : undefined}
          onClick={() => ctx.toggle(key, scope)}
          title={row.why}
        >
          <ChevronRight className="ph-need-chevron" aria-hidden="true" />
          <ProjectMark row={row} />
          <Mark aria-hidden="true" className="ph-need-kind" />
          <span className="ph-need-ref">{row.ref}</span>
          <span className="ph-need-title">{row.title}</span>
          <span className="ph-need-avatar" title={row.askedBy ?? undefined}>
            {row.askedBy && <Identicon seed={row.askedBy} />}
          </span>
          <time dateTime={new Date(row.since).toISOString()} className="ph-need-age">
            {formatWaited(Date.now() - row.since)}
          </time>
        </button>
        <button
          type="button"
          className="ph-need-side"
          aria-label={`Open ${row.title} in the side panel`}
          title="Open in the side panel"
          onClick={() => ctx.side(row.key)}
        >
          <PanelRightOpen aria-hidden="true" />
        </button>
      </div>
      {expanded && (
        <div id={regionId}>
          <Detail key={row.key} row={row} />
        </div>
      )}
    </li>
  );
}

export function ProjectsHomeNeeds({
  scope,
  projectId,
  unknown = false,
}: {
  scope: Scope;
  projectId?: string;
  unknown?: boolean;
}) {
  const ctx = useNeeds();
  const [more, setMore] = useState(false);
  const heading = useId();
  const entries = new Map(ctx.rows.map((row) => [row.key, row]));
  for (const receipt of ctx.receipts) if (!entries.has(receipt.row.key)) entries.set(receipt.row.key, receipt.row);
  const all = [...entries.values()]
    .filter((row) => scope === "queue" || row.project.id === projectId)
    .sort((a, b) => a.since - b.since || a.key.localeCompare(b.key));
  const total =
    all.length -
    ctx.receipts.filter(
      (entry) => entries.has(entry.row.key) && (scope === "queue" || entry.row.project.id === projectId),
    ).length;
  const limit = scope === "queue" && !more ? 6 : all.length;
  const shown = all.slice(0, limit);
  const selected = all.find((row) => scope + "/" + row.key === ctx.open);
  if (selected && !shown.includes(selected)) shown[shown.length - 1] = selected;
  return (
    <section
      className="ph-needs"
      aria-labelledby={scope === "queue" ? heading : undefined}
      aria-label={scope === "card" ? "Needs you in this project" : undefined}
    >
      {scope === "queue" && (
        <h2 id={heading}>
          Needs you{" "}
          <span className="ph-need-count" title={unknown ? "Some sources are unavailable" : undefined}>
            {total}
            {unknown && "+"}
          </span>
        </h2>
      )}
      <div className="ph-need-queue">
        {all.length ? (
          <ul>
            {shown.map((row) => (
              <NeedRow key={row.key} row={row} scope={scope} />
            ))}
          </ul>
        ) : (
          <div className="ph-need-empty">
            {!unknown && <Check aria-hidden="true" />}
            {unknown ? "Waiting for project activity" : "Nothing needs you"}
          </div>
        )}
        {scope === "queue" && all.length > 6 && (
          <button
            className="ph-need-more"
            type="button"
            aria-expanded={more}
            aria-label={more ? "Show fewer" : `Show ${all.length - 6} more`}
            onClick={() => setMore(!more)}
          >
            {more ? "Show fewer" : `+${all.length - 6}`}
            <ChevronDown aria-hidden="true" />
          </button>
        )}
      </div>
    </section>
  );
}

export function ProjectsHomeNeedDetail({ itemKey }: { itemKey: string }) {
  const ctx = useNeeds();
  const receipt = ctx.receipts.find((entry) => entry.row.key === itemKey);
  if (receipt) return <NeedReceipt receipt={receipt} />;
  const row = ctx.rows.find((entry) => entry.key === itemKey);
  if (!row) return <p className="ph-need-empty">This item no longer needs you.</p>;
  return (
    <article className="ph-need-inspector">
      <header>
        <span className="ph-need-inspector-meta">
          <ProjectMark row={row} />
          <span>{row.project.name}</span>
          {row.ref && <span className="ph-need-ref">{row.ref}</span>}
        </span>
        <h2>{row.title}</h2>
        {row.askedBy && (
          <span className="ph-need-inspector-who">
            <Identicon seed={row.askedBy} />
            <span>{row.askedBy}</span>
          </span>
        )}
      </header>
      <Detail key={row.key} row={row} />
    </article>
  );
}

function Reply({
  label,
  placeholder = label,
  submit,
  cancel,
  disabled,
  maxLength,
}: {
  label: string;
  placeholder?: string;
  submit: (text: string) => void;
  cancel?: () => void;
  disabled?: boolean;
  maxLength?: number;
}) {
  const [text, setText] = useState("");
  return (
    <form
      className="ph-need-reply"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && !disabled) submit(text.trim());
      }}
    >
      <input
        aria-label={label}
        placeholder={placeholder}
        value={text}
        maxLength={maxLength}
        disabled={disabled}
        onChange={(event) => setText(event.target.value)}
      />
      <button type="submit" disabled={!text.trim() || disabled} aria-label={"Submit " + label.toLowerCase()}>
        <Send />
      </button>
      {cancel && (
        <button type="button" aria-label="Cancel" onClick={cancel}>
          <X />
        </button>
      )}
    </form>
  );
}

function Discussion({ row, threadId }: { row: ProjectsHomeNeed; threadId: string }) {
  const port = useRuntimeCommentsPort();
  const [entries, setEntries] = useState<CommentEntryView[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!port) return;
    let version = 0;
    const read = async () => {
      const current = ++version;
      try {
        const page = await port.listEntries(threadId, { limit: 20 });
        if (version === current) {
          setEntries(page.entries);
          setError("");
        }
      } catch (error) {
        if (version === current) setError(String(error));
      }
    };
    void read();
    const unsubscribe = port.subscribe((change) => {
      if (change.threadId === threadId) void read();
    });
    return () => {
      version++;
      unsubscribe();
    };
  }, [port, threadId]);
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {!port ? <p>Discussion unavailable.</p> : !entries && !error ? <p>Reading discussion…</p> : null}
      {entries?.map((entry) => (
        <div key={entry.id} className="ph-need-msg">
          <Identicon seed={entry.author.id || entry.author.label || "user"} />
          <div>
            <small>{entry.author.label}</small>
            <p>{entry.body}</p>
          </div>
        </div>
      ))}
      {port && (
        <Reply
          label="Reply"
          placeholder="Reply…"
          disabled={!entries || !!error}
          submit={(text) => deferNeedWrite(row, "Adding reply", () => port.appendComment(threadId, text))}
        />
      )}
    </>
  );
}

function Detail({ row }: { row: ProjectsHomeNeed }) {
  const body = row.body;
  const [mode, setMode] = useState<"normal" | "return" | "later">("normal");
  const [windowTime, setWindowTime] = useState("");
  let content: ReactNode;
  if (body.kind === "archive") {
    const { prompt } = body;
    content = (
      <>
        <p>
          <Clock3 /> Last activity {prompt.quietDays} days ago
        </p>
        <div className="ph-need-actions">
          <button type="button" onClick={() => void recordNeed(row, "Archived", prompt.archive)}>
            <Archive />
            Archive
          </button>
          <button
            type="button"
            title="Ask again in five days"
            onClick={() => void recordNeed(row, "Kept · asks again in 5 days", prompt.keep)}
          >
            <Clock3 />
            Keep
          </button>
        </div>
      </>
    );
  } else if (body.kind === "decision") {
    const answer = (given: Parameters<typeof recordDecision>[1], label: string) =>
      void recordNeed(row, label, () => recordDecision(body, given));
    content = (
      <>
        {body.decision.context && <p>{body.decision.context}</p>}
        <div className="ph-need-options">
          {body.decision.options.map((option) => (
            <button
              key={option.key}
              type="button"
              disabled={!body.source.answer}
              onClick={() => answer({ kind: "option", key: option.key }, option.key + " · " + option.label)}
            >
              <strong>
                <kbd>{option.key}</kbd>
                {option.label}
              </strong>
              {option.description && <span>{option.description}</span>}
            </button>
          ))}
        </div>
        <Reply
          label="Answer"
          placeholder="Or write an answer…"
          disabled={!body.source.answer}
          submit={(text) => answer({ kind: "text", text }, "Answer recorded")}
        />
      </>
    );
  } else if (body.kind === "discussion") {
    content = <Discussion row={row} threadId={body.threadId} />;
  } else {
    const ticket = body.ticket;
    const Description = body.review?.Description;
    const install = body.kind === "install";
    content = (
      <>
        {ticket.description && (
          <div className="ph-need-description">
            {Description ? <Description text={ticket.description} /> : <p>{ticket.description}</p>}
          </div>
        )}
        {install && ticket.scheduledStart && (
          <p>
            <Clock3 /> {ticket.scheduledStart.replace("T", " ")}
          </p>
        )}
        {!body.review ? (
          <p>Ticket actions are unavailable.</p>
        ) : mode === "return" ? (
          <Reply
            label="Reason"
            placeholder="Reason, in one line…"
            maxLength={500}
            cancel={() => setMode("normal")}
            submit={(reason) => changeNeedTicket(row, ticket, { kind: "return", reason })}
          />
        ) : mode === "later" ? (
          <form
            className="ph-need-actions"
            onSubmit={(event) => {
              event.preventDefault();
              if (new Date(windowTime).getTime() > Date.now())
                changeNeedTicket(row, ticket, { kind: "later", time: windowTime });
            }}
          >
            <input
              type="datetime-local"
              aria-label="Next install window"
              value={windowTime}
              onChange={(event) => setWindowTime(event.target.value)}
            />
            <button type="submit" disabled={!(new Date(windowTime).getTime() > Date.now())}>
              Save window
            </button>
            <button type="button" onClick={() => setMode("normal")}>
              Cancel
            </button>
          </form>
        ) : (
          <div className="ph-need-actions">
            <button
              type="button"
              className="ph-need-approve"
              title={install ? "Approve this install window" : "Accept and move this ticket to Done"}
              onClick={() => changeNeedTicket(row, ticket, { kind: install ? "approve-install" : "accept" })}
            >
              <Check />
              {install ? "Go" : "Accept"}
            </button>
            <button
              type="button"
              title={
                install
                  ? "Choose the next install window"
                  : row.askedBy
                    ? "Return to " + row.askedBy
                    : "Return to active work, unassigned"
              }
              onClick={() => setMode(install ? "later" : "return")}
            >
              {install ? <Clock3 /> : <CornerUpLeft />}
              {install ? "Later" : "Send back"}
            </button>
          </div>
        )}
      </>
    );
  }
  return <div className="ph-need-detail">{content}</div>;
}
