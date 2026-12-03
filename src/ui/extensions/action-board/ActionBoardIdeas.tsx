// Ideas (ruling 3, Owner 2026-12-02; drawn in v25): the board's uncounted
// place. What used to sit in a "Later" column lives here, per project: jot a
// line, add an optional note, Promote it to a ticket, story or epic in a
// chosen column, or discard it. An idea is a record like any ticket (it keeps
// its alias and history), with `idea` set: it is on no board view and in no
// count until it is promoted.
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { ArrowUp, BookOpen, Layers, Plus, Sparkles, Ticket, Trash2 } from "lucide-react";
import { Button, IconButton, Textarea } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { cn } from "@/lib/utils";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import {
  captureBoardIntent,
  dispatchBoardGesture,
  reportBoardGesture,
  useActionColumns,
  type BoardIntent,
} from "./actionBoardColumns";
import { actionDisplayTitle, type ActionItem, type ActionItemKind } from "./actionBoardModel";
import { createBoardTicket } from "./ActionBoardCreation";
import {
  backendRefusalText,
  commentThreadsBlockingDelete,
  deleteActionBoardItem,
  gestureVisit,
  updateActionBoardItem,
} from "./actionBoardStore";
import "./action-board-i2.css";

const PROMOTE_KINDS: ReadonlyArray<{ kind: ActionItemKind; label: string; hint: string; Icon: typeof Ticket }> = [
  { kind: "ticket", label: "Ticket", hint: "one piece of work", Icon: Ticket },
  { kind: "story", label: "Story", hint: "holds tickets as subtasks", Icon: Layers },
  { kind: "epic", label: "Epic", hint: "holds stories", Icon: BookOpen },
];

/** The ideas a board shows: its project's, or every project's on the global board. */
export function ideasOf(items: readonly ActionItem[], scope: string | null): ActionItem[] {
  return items
    .filter((item) => item.idea && (scope === null || (item.egregoreProjectId || "") === scope))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Move a ticket to Ideas: off the board and out of every count (a subtask
 * leaves its story). The write names the intent's project as the expected
 * one, so the store refuses it inside its transaction if the ticket moved to
 * another project after the control opened. `currentScope`, when given, is
 * the ticket's project now: a move seen before sending is refused here.
 */
export function moveToIdeas(
  item: Pick<ActionItem, "id" | "egregoreProjectId">,
  intent: BoardIntent = captureBoardIntent(item.egregoreProjectId || "", item.id),
  options: { currentScope?: () => string | null } = {},
): Promise<unknown> {
  return dispatchBoardGesture(
    intent,
    () => updateActionBoardItem(item.id, { idea: true }, gestureVisit(intent), { expectedProjectId: intent.scope }),
    options.currentScope ? { currentScope: options.currentScope } : {},
  );
}

// --- Jots not confirmed yet, kept above the view ---------------------------

type Jot = { key: number; board: string; scope: string; projectName: string; title: string; failed: boolean };
let jotSerial = 0;
let jotList: readonly Jot[] = [];
const jotsByBoard = new Map<string, readonly Jot[]>();
const jotListeners = new Set<() => void>();
const NO_JOTS: readonly Jot[] = [];

/** The board a jot belongs to: a project, the loose tickets' board, or every project. */
function jotBoardKey(scope: string | null): string {
  return scope === null ? "\u0000all" : scope;
}

function publishJots(next: readonly Jot[]) {
  jotList = next;
  jotsByBoard.clear();
  for (const entry of next) jotsByBoard.set(entry.board, [...(jotsByBoard.get(entry.board) ?? []), entry]);
  for (const listener of [...jotListeners]) listener();
}

function subscribeJots(listener: () => void) {
  jotListeners.add(listener);
  return () => { jotListeners.delete(listener); };
}

function jotsOf(board: string): readonly Jot[] {
  return jotsByBoard.get(board) ?? NO_JOTS;
}

function removeJot(key: number) {
  publishJots(jotList.filter((entry) => entry.key !== key));
}

/** Send a jot to the board it was jotted on; it stays listed until the store confirms it. */
function sendJot(entry: Jot, onError: (message: string | null) => void) {
  const intent = captureBoardIntent(entry.scope, "");
  onError(null);
  publishJots([entry, ...jotList.filter((other) => other.key !== entry.key)]);
  const pending = createBoardTicket(intent, entry.projectName, { title: entry.title, idea: true });
  pending.then(
    () => removeJot(entry.key),
    () => publishJots(jotList.map((other) => other.key === entry.key ? { ...other, failed: true } : other)),
  );
  reportBoardGesture(intent, pending, onError, backendRefusalText);
}

export const __ideasJotsTest = { reset: () => publishJots([]) };

export function ActionBoardIdeas({ ideas, scope, projectName, projectLabel }: {
  ideas: readonly ActionItem[];
  /** The project the board is locked or filtered to; null: every project. */
  scope: string | null;
  projectName: string;
  /** A project's display name by id (the global board labels each idea). */
  projectLabel?(projectId: string): string;
}) {
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [promoting, setPromoting] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus({ preventScroll: true }); }, []);

  // A jot is kept, apart from the field, until the store confirms it: the
  // field is free for the next idea at once, and a refused save stays shown
  // (with Retry) instead of vanishing. Jots live above the view (the module
  // store below), so leaving Ideas and coming back keeps them; each keeps the
  // board it was jotted on, and Retry sends it there, never to another.
  const board = jotBoardKey(scope);
  const jots = useSyncExternalStore(subscribeJots, () => jotsOf(board), () => jotsOf(board));
  const jot = (title: string) => sendJot({ key: ++jotSerial, board, scope: scope ?? "", projectName, title, failed: false }, setError);
  const retry = (entry: Jot) => sendJot({ ...entry, failed: false }, setError);
  const dropJot = (key: number) => removeJot(key);
  const run = (item: ActionItem, write: (intent: BoardIntent) => Promise<unknown>) => {
    const intent = captureBoardIntent(item.egregoreProjectId || "", item.id);
    setError(null);
    reportBoardGesture(intent, dispatchBoardGesture(intent, () => write(intent)), setError, backendRefusalText);
  };
  const discard = (item: ActionItem) => {
    const intent = captureBoardIntent(item.egregoreProjectId || "", item.id);
    setError(null);
    const pending = dispatchBoardGesture(intent, () => deleteActionBoardItem(item.id, {}, gestureVisit(intent)))
      .catch((failure: unknown) => {
        const threads = commentThreadsBlockingDelete(failure, item.id);
        throw threads ? new Error(`This idea has ${threads.count} comment ${threads.count === 1 ? "thread" : "threads"}: open it as a ticket to delete it with them.`) : failure;
      });
    reportBoardGesture(intent, pending, setError, backendRefusalText);
  };

  return (
    <div className="lens-board-ideas" aria-label="Ideas">
      <div className="lens-board-ideas-head">
        <h2>Ideas</h2>
        <span className="lens-board-ideas-count">{ideas.length}</span>
        <span className="lens-board-uncounted" title="Not on the board, the Overview, the calendar or any report">never counted</span>
        <span className="lens-board-ideas-sub">{scope ? `For ${projectName || "this board"}.` : "Across every project."} Half-formed is fine.</span>
      </div>
      <label className="lens-board-ideas-new">
        <Plus aria-hidden="true" />
        <input
          ref={input}
          type="text"
          aria-label="New idea"
          placeholder="Jot an idea and press Enter…"
          autoComplete="off"
          maxLength={300}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
            if (event.key !== "Enter" || isImeComposing(event)) return;
            const title = event.currentTarget.value.trim();
            if (!title) return;
            event.preventDefault();
            event.currentTarget.value = "";
            jot(title);
          }}
        />
        <kbd>Enter</kbd>
      </label>
      {error ? <p className="lens-board-columns-error" role="alert">{error}</p> : null}
      {jots.length ? (
        <ul className="lens-board-ideas-list" aria-label="Ideas not saved yet">
          {jots.map((entry) => (
            <li key={entry.key} className="lens-board-idea" data-pending={entry.failed ? "failed" : "saving"}>
              <span className="lens-board-idea-main">
                <span className="lens-board-idea-dot" aria-hidden="true" />
                <span className="lens-board-idea-title">{entry.title}</span>
              </span>
              <span className="lens-board-idea-meta">{entry.failed ? "Not saved" : "Saving…"}</span>
              <span className="lens-board-idea-acts" data-shown={entry.failed || undefined}>
                {entry.failed ? (
                  <>
                    <Button variant="outline" size="xs" type="button" aria-label={`Retry ${entry.title}`} onClick={() => retry(entry)}>Retry</Button>
                    <IconButton variant="ghost" size="icon-xs" type="button" aria-label={`Drop ${entry.title}`} title="Drop" onClick={() => dropJot(entry.key)}>
                      <Trash2 aria-hidden="true" />
                    </IconButton>
                  </>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {ideas.length ? (
        <ul className="lens-board-ideas-list">
          {ideas.map((item) => (
            <IdeaRow
              key={item.id}
              item={item}
              open={openId === item.id}
              promoting={promoting === item.id}
              projectLabel={scope === null ? projectLabel?.(item.egregoreProjectId) ?? item.project : null}
              onToggle={() => { setOpenId(openId === item.id ? null : item.id); setPromoting(null); }}
              onPromoteMenu={() => setPromoting(promoting === item.id ? null : item.id)}
              onNote={(description) => run(item, (intent) => updateActionBoardItem(item.id, { description }, gestureVisit(intent)))}
              onPromote={(kind, status) => {
                setPromoting(null);
                run(item, (intent) => updateActionBoardItem(item.id, { idea: false, kind, status }, gestureVisit(intent)));
              }}
              onDiscard={() => discard(item)}
            />
          ))}
        </ul>
      ) : (
        <div className="lens-board-ideas-empty">
          <Sparkles aria-hidden="true" />
          <b>No ideas here yet</b>
          <span>Jot one above. Nothing here is counted until you promote it.</span>
        </div>
      )}
    </div>
  );
}

function IdeaRow({ item, open, promoting, projectLabel, onToggle, onPromoteMenu, onNote, onPromote, onDiscard }: {
  item: ActionItem;
  open: boolean;
  promoting: boolean;
  projectLabel: string | null;
  onToggle(): void;
  onPromoteMenu(): void;
  onNote(description: string): void;
  onPromote(kind: ActionItemKind, status: string): void;
  onDiscard(): void;
}) {
  const title = actionDisplayTitle(item);
  return (
    <li className="lens-board-idea" data-open={open || undefined}>
      <button type="button" className="lens-board-idea-main" aria-expanded={open} onClick={onToggle}>
        <span className="lens-board-idea-dot" aria-hidden="true" />
        <span className="lens-board-idea-title">{title}</span>
      </button>
      <span className="lens-board-idea-meta">
        {projectLabel ? <span className="lens-board-idea-project">{projectLabel}</span> : null}
        {item.ref ? <span className="lens-board-idea-ref" title={`Keeps ${item.ref} when promoted`}>{item.ref}</span> : null}
        <span>{formatRelativeTime(item.createdAt)}</span>
      </span>
      <span className="lens-board-idea-acts">
        <Button variant="outline" size="xs" type="button" aria-haspopup="dialog" aria-expanded={promoting}
          title="Make it a ticket, story or epic on the board" onClick={onPromoteMenu}>
          <ArrowUp aria-hidden="true" />Promote
        </Button>
        <IconButton variant="ghost" size="icon-xs" type="button" aria-label={`Discard ${title}`} title="Discard" onClick={onDiscard}>
          <Trash2 aria-hidden="true" />
        </IconButton>
      </span>
      {promoting ? <PromotePanel item={item} onPromote={onPromote} onCancel={onPromoteMenu} /> : null}
      {open ? (
        <div className="lens-board-idea-body">
          <Textarea
            aria-label={`Note for ${title}`}
            rows={2}
            placeholder="Add a note (optional)…"
            defaultValue={item.description}
            onBlur={(event) => {
              const next = event.currentTarget.value;
              if (next !== item.description) onNote(next);
            }}
          />
          <span className="lens-board-idea-hint">Ideas carry a line and a note. Owner, status, due date and subtasks start when it is promoted.</span>
        </div>
      ) : null}
    </li>
  );
}

/** Promote to: a kind, a column of the idea's own board (not a finished one), then Create. */
function PromotePanel({ item, onPromote, onCancel }: {
  item: ActionItem;
  onPromote(kind: ActionItemKind, status: string): void;
  onCancel(): void;
}) {
  const board = useActionColumns(item.egregoreProjectId || "");
  const open = board.columns.filter((column) => column.kind !== "done" && column.kind !== "dropped");
  const [kind, setKind] = useState<ActionItemKind>("ticket");
  const [status, setStatus] = useState(board.fallback_id);
  const chosen = open.some((column) => column.id === status) ? status : open[0]?.id ?? "";
  return (
    <div className="lens-board-idea-promote" role="dialog" aria-label={`Promote ${actionDisplayTitle(item)}`}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onCancel(); } }}>
      <div className="lens-board-idea-promote-h">Promote to</div>
      <div role="radiogroup" aria-label="Kind">
        {PROMOTE_KINDS.map(({ kind: value, label, hint, Icon }) => (
          <button key={value} type="button" role="radio" aria-checked={kind === value}
            className={cn("lens-board-idea-kind")} onClick={() => setKind(value)}>
            <Icon aria-hidden="true" /><span>{label}</span><em>{hint}</em>
          </button>
        ))}
      </div>
      <div className="lens-board-idea-promote-h">Into</div>
      <div className="lens-board-idea-cols" role="radiogroup" aria-label="Column">
        {open.map((column) => (
          <button key={column.id} type="button" role="radio" aria-checked={chosen === column.id}
            className="lens-board-idea-col" onClick={() => setStatus(column.id)}>{column.name}</button>
        ))}
      </div>
      <div className="lens-board-idea-promote-foot">
        <Button variant="ghost" size="xs" type="button" onClick={onCancel}>Cancel</Button>
        <Button variant="primary" size="xs" type="button" disabled={!chosen} onClick={() => onPromote(kind, chosen)}>
          Create {kind}
        </Button>
      </div>
    </div>
  );
}
