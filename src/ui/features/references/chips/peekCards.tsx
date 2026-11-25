// What each kind's peek shows, from real data only (Owner 2026-11-25):
// ticket = ring, number, state, age, the full title, the assignee, and the
// description as the card draws it (capped, fading); decision = mark, title,
// context, state, the chosen option and who answered (or the options and the
// suggested one); channel = its latest two messages; agent = state and what
// it is on; file = the lines at the reference, the first lines, or a
// thumbnail; message = sender, where, first lines. Every value is drawn as
// text; a description goes through the card's own safe Markdown renderer.
// Something missing shows its missing state; something unreadable shows
// nothing more than the chip already says.
import { useSyncExternalStore, type RefObject } from "react";
import { ArrowRight, ArrowUpRight, Check, Copy, ExternalLink, Pin } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { ticketStage, ticketStatusLabel } from "./ticketStatus";
import { TaskDescription } from "@/ui/extensions/action-board/ActionBoardTaskOpen";
import type { ActionDecision, PersistedActionItem } from "@/runtime/implementations/tauriDomains";
import { toast } from "@/stores/toasts";
import { ProjectReferenceScope, ReferenceText } from "../ReferenceLink";
import {
  resolveScopedName,
  scopedReferencesRevision,
  subscribeScopedReferences,
  type ReferencePeekData,
  type ReferencePeekMessage,
  type ReferenceScope,
} from "../references";
import { useProjectReferenceScope } from "../useProjectReferenceScope";
import { useReferenceData } from "./referenceData";
import {
  aliasKey,
  aliasLoader,
  filePeekKey,
  filePeekLoader,
  scopedPeekKey,
  scopedPeekLoader,
  type AliasTarget,
  type FilePeek,
} from "./referenceLoaders";
import { AgentMark, ChannelMark, DecisionMark, FileMark, fileMarkType, MessageMark, TicketMark } from "./ReferenceChip";
import { PersonChip } from "./kindChips";
import type { PeekActions, PeekTarget } from "./ReferencePeek";

type CardProps = {
  target: PeekTarget;
  actions: PeekActions;
  pinned: boolean;
  pinRef: RefObject<HTMLButtonElement>;
  onPin: () => void;
};

export default function PeekCard(props: CardProps) {
  const { target } = props;
  if (target.kind === "ticket") return <TicketPeek {...props} alias={target.alias} />;
  if (target.kind === "decision") return <DecisionPeek {...props} alias={target.alias} />;
  if (target.kind === "file") return <FilePeekCard {...props} path={target.path} line={target.line} />;
  if (target.kind === "person") return <PersonPeek {...props} name={target.name} role={target.role} projectId={target.projectId ?? null} scope={target.scope ?? null} />;
  return <ScopedPeek {...props} />;
}

// ---- foot ------------------------------------------------------------------

function Foot({ actions, pinned, pinRef, onPin }: Omit<CardProps, "target">) {
  const pin = (
    <button
      ref={pinRef}
      type="button"
      className="lens-peek-pin"
      aria-pressed={pinned}
      aria-label={pinned ? "Close the pinned peek" : "Pin this peek"}
      title={pinned ? "Pinned: Esc closes" : "Pin (P)"}
      onClick={onPin}
    >
      <Pin aria-hidden="true" strokeWidth={1.75} />
    </button>
  );
  if (pinned) {
    return (
      <div className="lens-peek-foot">
        {actions.open ? (
          <button type="button" className="lens-peek-btn" onClick={actions.open}>
            <ArrowRight aria-hidden="true" strokeWidth={1.75} />Open
          </button>
        ) : null}
        {actions.source ? (
          <button type="button" className="lens-peek-btn" onClick={actions.source}>
            <ArrowUpRight aria-hidden="true" strokeWidth={1.75} />Go to source
          </button>
        ) : null}
        {actions.copy ? (
          <button
            type="button"
            className="lens-peek-btn"
            title={`Copy ${actions.copy}`}
            onClick={() => {
              const text = actions.copy ?? "";
              void navigator.clipboard?.writeText(text).catch((error: unknown) => {
                toast({ kind: "error", message: `Could not copy ${text}. ${String(error)}` });
              });
            }}
          >
            <Copy aria-hidden="true" strokeWidth={1.75} />Copy
          </button>
        ) : null}
        {actions.extra ? (
          <button type="button" className="lens-peek-btn" onClick={actions.extra.run}>
            <ExternalLink aria-hidden="true" strokeWidth={1.75} />{actions.extra.label}
          </button>
        ) : null}
        <span className="lens-peek-hint" />
        {pin}
      </div>
    );
  }
  return (
    <div className="lens-peek-foot">
      <span className="lens-peek-go">
        <ArrowRight aria-hidden="true" strokeWidth={1.75} />
        <span>{actions.place}</span>
      </span>
      <span className="lens-peek-hint">click to open</span>
      {pin}
    </div>
  );
}

/** A thing that cannot be opened: the foot says so and offers nothing (no open, no pin). */
function UnavailableFoot({ text }: { text: string }) {
  return (
    <div className="lens-peek-foot" data-unavailable="true">
      <span className="lens-peek-go"><span>{text}</span></span>
    </div>
  );
}

function Loading() {
  return <div className="lens-peek-loading" aria-hidden="true" />;
}

function Missing({ lead, title, note, ...foot }: Omit<CardProps, "target"> & { lead: JSX.Element; title: string; note: string }) {
  return (
    <>
      <div className="lens-peek-row">
        <span className="lens-peek-lead" data-lead="missing">{lead}</span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            <span className="lens-peek-who">{title}</span>
            <span className="lens-peek-state lens-peek-st-blocked">Not found</span>
          </div>
        </div>
      </div>
      <div className="lens-peek-note">{note}</div>
      <Foot {...foot} />
    </>
  );
}

/** Unreadable here: the name only, no error. */
function Plain({ lead, title, ...foot }: Omit<CardProps, "target"> & { lead: JSX.Element; title: string }) {
  return (
    <>
      <div className="lens-peek-row">
        <span className="lens-peek-lead">{lead}</span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1"><span className="lens-peek-who">{title}</span></div>
        </div>
      </div>
      <Foot {...foot} />
    </>
  );
}

// ---- ticket ----------------------------------------------------------------

const STAGE_CLASS: Record<string, string> = {
  backlog: "lens-peek-st-back",
  todo: "lens-peek-st-todo",
  in_progress: "lens-peek-st-doing",
  in_review: "lens-peek-st-review",
  blocked: "lens-peek-st-blocked",
  done: "lens-peek-st-done",
  cancelled: "lens-peek-st-cancel",
};

function TicketPeek({ alias, ...props }: CardProps & { alias: string }) {
  const state = useReferenceData<AliasTarget>(aliasKey(alias), aliasLoader(alias, "task"));
  if (!state || state.status === "loading") return <Loading />;
  if (state.status === "missing") {
    return <Missing {...props} lead={<TicketMark status={null} />} title={alias} note={`No ticket ${alias} on this board now.`} />;
  }
  if (state.status !== "ready" || state.data.kind !== "task") return <Plain {...props} lead={<TicketMark status={null} />} title={alias} />;
  return <TicketBody {...props} alias={alias} task={state.data.task} />;
}

function TicketBody({ alias, task, ...props }: CardProps & { alias: string; task: PersistedActionItem }) {
  const scope = task.egregoreProjectId ?? "";
  const stage = ticketStage(task);
  const owner = task.assignee?.id?.trim() ?? "";
  return (
    <>
      <div className="lens-peek-row">
        <span className="lens-peek-lead"><TicketMark status={task.status} scope={scope} /></span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            <span className="lens-peek-scope">{task.ref || alias}</span>
            <span className={`lens-peek-state ${STAGE_CLASS[stage] ?? ""}`}>{ticketStatusLabel(task)}</span>
            <span className="lens-peek-when">{formatRelativeTime(task.updatedAt)}</span>
          </div>
          <div className="lens-peek-title">{task.title}</div>
          <div className="lens-peek-meta">
            {owner ? <PersonChip name={owner} /> : <span>no one assigned</span>}
            {task.project ? <span>{task.project}</span> : null}
          </div>
        </div>
      </div>
      <div className="lens-peek-desc" data-full={props.pinned ? "true" : "false"}>
        {task.description.trim() ? (
          <ProjectReferenceScope projectId={task.egregoreProjectId || null}>
            <TaskDescription text={task.description} />
          </ProjectReferenceScope>
        ) : <p>No description.</p>}
      </div>
      <Foot {...props} />
    </>
  );
}

// ---- decision --------------------------------------------------------------

function DecisionPeek({ alias, ...props }: CardProps & { alias: string }) {
  const state = useReferenceData<AliasTarget>(aliasKey(alias), aliasLoader(alias, "decision"));
  if (!state || state.status === "loading") return <Loading />;
  if (state.status === "missing") {
    return <Missing {...props} lead={<DecisionMark state={null} />} title={alias} note={`No decision ${alias} on this board now.`} />;
  }
  if (state.status !== "ready" || state.data.kind !== "decision") return <Plain {...props} lead={<DecisionMark state={null} />} title={alias} />;
  return <DecisionBody {...props} decision={state.data.decision} />;
}

function DecisionBody({ decision, ...props }: CardProps & { decision: ActionDecision }) {
  return (
    <>
      <DecisionRows decision={decision} />
      <Foot {...props} />
    </>
  );
}

/** A decision's recorded state in the reference overlay: the peek's rows, no foot. */
export function DecisionSummary({ decision }: { decision: ActionDecision }) {
  return <div className="lens-refoverlay-summary"><DecisionRows decision={decision} /></div>;
}

function DecisionRows({ decision }: { decision: ActionDecision }) {
  const { state, answer } = decision;
  const stateLabel =
    state === "decided" ? <span className="lens-peek-state lens-peek-st-done">Decided</span>
      : state === "withdrawn" ? <span className="lens-peek-state lens-peek-st-cancel">Withdrawn</span>
        : <span className="lens-peek-state lens-peek-st-wait">Waiting for you</span>;
  let body: JSX.Element;
  if (state === "decided" && answer) {
    // The local user answered: "you" (as the mock-up draws it); an agent: its name.
    const who = answer.by?.type === "user" ? "you" : answer.by?.label?.trim() ?? "";
    body = (
      <>
        <div className="lens-peek-answer">
          <Check aria-hidden="true" strokeWidth={2} />
          <span>{answer.option_label || answer.text || answer.option_key || "Answered"}</span>
          {who ? <PersonChip name={who} /> : null}
        </div>
        {answer.note?.trim() ? <div className="lens-peek-note">“{answer.note.trim()}”</div> : null}
      </>
    );
  } else if (state === "withdrawn") {
    body = (
      <div className="lens-peek-answer" data-quiet="true">
        <span>No answer; {decision.options.length} {decision.options.length === 1 ? "option was" : "options were"} offered</span>
      </div>
    );
  } else {
    const suggested = decision.options.find((option) => option.key === decision.recommended_key);
    const asker = decision.asked_by?.label?.trim();
    body = (
      <div className="lens-peek-answer">
        <span className="lens-peek-keys" aria-label={`${decision.options.length} options`}>
          {decision.options.map((option) => (
            <i key={option.key} data-suggested={option.key === decision.recommended_key ? "true" : "false"}>{option.key}</i>
          ))}
        </span>
        {suggested ? (
          <span className="lens-peek-suggest">
            {asker ? <><PersonChip name={asker} /> suggests </> : "Suggested: "}
            <b>{suggested.label}</b>
          </span>
        ) : <span className="lens-peek-suggest">{decision.options.length} options</span>}
      </div>
    );
  }
  return (
    <>
      <div className="lens-peek-row">
        <span className="lens-peek-lead" data-lead="decision"><DecisionMark state={state} /></span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            <span className="lens-peek-scope">{decision.ref}</span>
            {stateLabel}
            <span className="lens-peek-when">{formatRelativeTime(decision.decided_at ?? decision.created_at)}</span>
          </div>
          <div className="lens-peek-title">{decision.title}</div>
          {decision.context.trim() ? (
            <div className="lens-peek-text" data-lines="3"><ReferenceText text={decision.context.trim()} /></div>
          ) : null}
        </div>
      </div>
      {body}
    </>
  );
}

// ---- file ------------------------------------------------------------------

function sizeText(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number") return null;
  if (bytes < 1024) return `${bytes} B`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function FilePeekCard({ path, line, ...props }: CardProps & { path: string; line?: number }) {
  const state = useReferenceData<FilePeek>(filePeekKey(path, line), filePeekLoader(path, line), { abortOnRelease: true });
  const slash = path.lastIndexOf("/");
  const name = path.slice(slash + 1) || path;
  const folder = slash > 0 ? path.slice(0, slash + 1) : "/";
  if (!state || state.status === "loading") return <Loading />;
  if (state.status === "missing") {
    return <UnavailableFile name={name} folder={folder} line={line} state="Not found" note="No file at this path now." />;
  }
  if (state.status === "blocked") {
    // Outside the project folders (or a dot file, a system folder): nothing was read, nothing to open.
    return <UnavailableFile name={name} folder={folder} line={line} state="Unavailable" note="Lens previews files only inside this project's folders." />;
  }
  const data = state.status === "ready" ? state.data : null;
  const type = data?.type === "folder" ? "folder" : fileMarkType(path);
  const size = data?.type === "text" || data?.type === "image" ? sizeText(data.size) : null;
  return (
    <>
      <div className="lens-peek-row">
        <span className="lens-peek-lead" data-lead="file"><FileMark type={type} /></span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            <span className="lens-peek-who">{name}</span>
            {line ? <span className="lens-peek-scope">:{line}</span> : null}
            {size ? <span className="lens-peek-when">{size}</span> : null}
          </div>
          <div className="lens-peek-path" title={path}><bdi>{folder}</bdi></div>
        </div>
      </div>
      {data ? <FileBody data={data} path={path} line={line} /> : null}
      <Foot {...props} />
    </>
  );
}

/** An unavailable file's peek: its name and folder, why, and a foot that offers nothing. */
function UnavailableFile({ name, folder, line, state, note }: { name: string; folder: string; line?: number; state: string; note: string }) {
  return (
    <>
      <div className="lens-peek-row">
        <span className="lens-peek-lead" data-lead="missing"><FileMark type="missing" /></span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1">
            <span className="lens-peek-who">{name}</span>
            {line ? <span className="lens-peek-scope">:{line}</span> : null}
            <span className="lens-peek-state lens-peek-st-blocked">{state}</span>
          </div>
          <div className="lens-peek-path" title={`${folder}${name}`}><bdi>{folder}</bdi></div>
        </div>
      </div>
      <div className="lens-peek-note">{note}</div>
      <UnavailableFoot text="File unavailable" />
    </>
  );
}

function FileBody({ data, path, line }: { data: FilePeek; path: string; line?: number }) {
  if (data.type === "folder") return <div className="lens-peek-note">A folder.</div>;
  if (data.type === "image") {
    return data.src ? <img className="lens-peek-thumb" src={data.src} alt="" /> : null;
  }
  if (data.binary) return <div className="lens-peek-note">A binary file.</div>;
  if (data.empty) return null;
  if (TEXT_DOC.test(path) && !line) {
    return (
      <div className="lens-peek-md">
        {data.lines.map((text, index) => (
          <span key={index}>
            {index ? "\n" : null}
            {/^#{1,6}\s/.test(text) ? <b>{text.replace(/^#{1,6}\s+/, "")}</b> : text}
          </span>
        ))}
      </div>
    );
  }
  return (
    <div className="lens-peek-code" aria-label={`Lines ${data.start} to ${data.start + data.lines.length - 1}`}>
      {data.lines.map((text, index) => (
        <div key={index} className="lens-peek-code-line" data-hit={line && data.start + index === line ? "true" : "false"}>
          <i>{data.start + index}</i>
          <span>{text}</span>
        </div>
      ))}
    </div>
  );
}

const TEXT_DOC = /\.(md|mdx|txt|rst|adoc)$/i;

// ---- agents, channels, messages (a plugin kind's own peek) -------------------

function clock(when: number | null | undefined): string {
  if (!when) return "";
  const ms = when < 1e12 ? when * 1000 : when;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  if (Date.now() - ms > 24 * 60 * 60 * 1000) return formatRelativeTime(ms);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function firstLines(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 400);
}

function MessageRow({ message, scope }: { message: ReferencePeekMessage; scope?: string }) {
  return (
    <div className="lens-peek-row">
      <span className="lens-peek-lead" data-lead="avatar"><Identicon seed={message.from} /></span>
      <div className="lens-peek-main">
        <div className="lens-peek-l1">
          <span className="lens-peek-who" data-quiet="true">{message.from}</span>
          {scope ? <span className="lens-peek-scope">{scope}</span> : null}
          <span className="lens-peek-when">{clock(message.when)}</span>
        </div>
        <div className="lens-peek-text"><ReferenceText text={firstLines(message.text)} /></div>
      </div>
    </div>
  );
}

const PRESENCE: Record<string, { label: string; tone: string }> = {
  online: { label: "Online", tone: "lens-peek-st-done" },
  active: { label: "Online", tone: "lens-peek-st-done" },
  idle: { label: "Idle", tone: "lens-peek-st-todo" },
  busy: { label: "Busy", tone: "lens-peek-st-wait" },
  working: { label: "Busy", tone: "lens-peek-st-wait" },
  away: { label: "Away", tone: "lens-peek-st-cancel" },
  offline: { label: "Offline", tone: "lens-peek-st-cancel" },
};

function ScopedPeek(props: CardProps) {
  const target = props.target as Extract<PeekTarget, { kind: "scoped" }>;
  const state = useReferenceData<ReferencePeekData>(
    scopedPeekKey(target.reference.kind, target.entry),
    scopedPeekLoader(target.reference, target.entry, target.scope),
    { abortOnRelease: true, ttlMs: 15_000 },
  );
  const name = target.reference.value;
  const lead = target.style === "agent" ? <AgentMark name={name} /> : target.style === "channel" ? <ChannelMark /> : <MessageMark />;
  if (!state || state.status === "loading") return <Loading />;
  if (state.status !== "ready") return <Plain {...props} lead={lead} title={target.style === "link" ? target.entry.label : name} />;
  const data = state.data;
  if (data.type === "agent") {
    const presence = data.state ? PRESENCE[data.state.toLowerCase()] ?? { label: data.state, tone: "lens-peek-st-todo" } : null;
    return (
      <>
        <div className="lens-peek-row">
          <span className="lens-peek-lead" data-lead="avatar"><Identicon seed={data.name} /></span>
          <div className="lens-peek-main">
            <div className="lens-peek-l1">
              <span className="lens-peek-who">{data.name}</span>
              {data.harness ? <span className="lens-peek-scope">{data.harness}</span> : null}
              {presence ? <span className={`lens-peek-state ${presence.tone}`}>{presence.label}</span> : null}
            </div>
            {data.work ? (
              <div className="lens-peek-meta"><span className="lens-peek-text"><ReferenceText text={firstLines(data.work)} /></span></div>
            ) : <div className="lens-peek-snip">Not on anything the app knows of</div>}
          </div>
        </div>
        <Foot {...props} />
      </>
    );
  }
  if (data.type === "channel") {
    const last = data.messages[data.messages.length - 1];
    const senders = [...new Set(data.messages.map((message) => message.from))];
    return (
      <>
        <div className="lens-peek-row">
          <span className="lens-peek-lead"><ChannelMark /></span>
          <div className="lens-peek-main">
            <div className="lens-peek-l1">
              <span className="lens-peek-who">{data.name}</span>
              <span className="lens-peek-scope">channel</span>
              {last ? <span className="lens-peek-when">{clock(last.when)}</span> : null}
            </div>
            {senders.length || data.members != null ? (
              <div className="lens-peek-meta">
                {senders.length ? <span className="lens-peek-stack" aria-hidden="true">{senders.map((who) => <Identicon key={who} seed={who} />)}</span> : null}
                {data.members != null ? <span>{data.members} {data.members === 1 ? "member" : "members"}</span> : null}
              </div>
            ) : null}
          </div>
        </div>
        {data.messages.length ? (
          <div className="lens-peek-msgs">
            {data.messages.map((message, index) => <MessageRow key={index} message={message} />)}
          </div>
        ) : <div className="lens-peek-note">No messages yet.</div>}
        <Foot {...props} />
      </>
    );
  }
  return (
    <>
      <MessageRow message={{ from: data.from, when: data.when ?? null, text: data.text }} scope={data.where} />
      <Foot {...props} />
    </>
  );
}

// ---- a person or agent named without a Nexus identity here -------------------

/**
 * A person or agent named on a card or row: read (only now, the peek being
 * open) as the project's or surface's Nexus agent when an owner knows the
 * name there, so the peek shows its state and work; else who it is here.
 */
function PersonPeek({ name, role, projectId, scope, ...props }: CardProps & { name: string; role?: string; projectId: string | null; scope: ReferenceScope | null }) {
  const projectScope = useProjectReferenceScope(scope ? null : projectId);
  useSyncExternalStore(subscribeScopedReferences, scopedReferencesRevision, scopedReferencesRevision);
  const known = resolveScopedName("agent", name, scope ?? projectScope);
  if (known) {
    return <ScopedPeek {...props} target={{ kind: "scoped", style: "agent", reference: known.reference, entry: known.entry, scope: scope ?? projectScope }} />;
  }
  return (
    <>
      <div className="lens-peek-row">
        <span className="lens-peek-lead" data-lead="avatar"><Identicon seed={name} /></span>
        <div className="lens-peek-main">
          <div className="lens-peek-l1"><span className="lens-peek-who">{name}</span></div>
          {role ? <div className="lens-peek-snip">{role}</div> : null}
        </div>
      </div>
      <Foot {...props} />
    </>
  );
}
