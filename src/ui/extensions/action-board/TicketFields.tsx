import { formatSupportDetails } from "@/lib/humanLabels";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/ui/design/primitives";
import { dayClock, timeParts } from "@/ui/design/utils/dayClock";
import { MarkdownPathLink, MentionField, PersonChip, ProjectCoverageDoor, ReferenceText, useDocumentNoteMentions, type CommentMentionControl, type ProjectMeta } from "@/ui/extensions/host";
import type { ActionTrack } from "@/runtime/types/projects";
import { TicketStage } from "./BoardProgress";
import { boardTags } from "./actionBoardListModel";
import { backendRefusalText } from "./actionBoardStore";
import {
  EXECUTION_LABEL, formatActorDisplay, humanUiPartLabel, normalizeStringArray, OWNER_LABEL, PRIORITY_LABEL,
  projectTracks, SOURCE_LABEL, taskType, waitingOnLabel, type ActionItem, type DraftAction,
} from "./actionBoardModel";
import { itemTypes } from "./createItemRules";
import { useIdleReminders } from "./AgentNudges";
import { JiraChip } from "./jira/JiraChip";
import { useTicketOwnerDisplay } from "./ticketOwnerNames";
import { said } from "@/lib/boardWord";

type Patch = Partial<DraftAction>;
type Field = {
  id: string;
  label: string;
  /** What is stored, as it is written. Empty: not set. */
  value: string;
  shown?: ReactNode;
  /** Absent: only read. */
  edit?: { as: "text" | "long" | "date" | "datetime-local" | "number"; save: (text: string) => Patch }
    | { as: "choice"; choices: readonly { value: string; label: string }[]; save: (value: string) => Patch };
};

/** What the board takes. An idea and a decision are made and ended in other ways. */
const KINDS = Object.fromEntries(itemTypes.filter((name) => name !== "Idea" && name !== "Decision").map((name) => [name.toLowerCase(), name]));
const choices = (labels: Record<string, string>) => Object.entries(labels).map(([value, label]) => ({ value, label }));
const metaText = (item: ActionItem, key: string) => typeof item.metadata[key] === "string" ? item.metadata[key] as string : "";
const day = (text: string) => {
  const at = new Date(/T/.test(text) ? text : `${text}T00:00`);
  return Number.isNaN(at.getTime()) ? text : at.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" });
};
const moment = (text: string) => {
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? text : at.toLocaleString([], { day: "numeric", month: "short", ...timeParts() });
};
const link = (url: string) => /^https?:\/\//i.test(url) ? <MarkdownPathLink href={url}>{url.replace(/^https?:\/\/(www\.)?/i, "")}</MarkdownPathLink> : url;

function ticketFields(item: ActionItem, projects: readonly ProjectMeta[], tracks: readonly ActionTrack[]): Field[] {
  const text = (id: keyof Patch & string, label: string, shown?: (value: string) => ReactNode, as: "text" | "date" | "datetime-local" = "text"): Field => {
    const value = String(item[id as keyof ActionItem] ?? "");
    return { id, label, value, shown: value && shown ? shown(value) : undefined, edit: { as, save: (next) => ({ [id]: next.trim() }) } };
  };
  const meta = (key: string, label: string, as: "text" | "long" = "text"): Field => ({
    id: key, label, value: metaText(item, key),
    shown: <ReferenceText text={metaText(item, key)} projectId={item.egregoreProjectId || null} />,
    edit: { as, save: (next) => ({ metadata: { ...item.metadata, [key]: next.trim() } }) },
  });
  const type = taskType(item);
  const kinds: Record<string, string> = type in KINDS ? KINDS : { ...KINDS, [type]: type[0]!.toUpperCase() + type.slice(1) };
  const projectName = projects.find(({ id }) => id === item.egregoreProjectId)?.name ?? "";
  const sessions = item.linkedSessionIds;
  const own = projectTracks(tracks, item.egregoreProjectId).filter((track) => track.state === "active" || track.id === item.trackId);
  const tags = boardTags(item);
  return [
    { id: "kind", label: "Kind", value: type, shown: item.idea ? "Idea" : kinds[type], edit: type === "general" ? undefined : {
      as: "choice", choices: choices(kinds), save: (next) => ({ metadata: { ...item.metadata, ticketType: next }, labels: tags }) } },
    { id: "priority", label: "Priority", value: item.priority, shown: PRIORITY_LABEL[item.priority], edit: {
      as: "choice", choices: choices(PRIORITY_LABEL), save: (next) => ({ priority: next as ActionItem["priority"] }) } },
    { id: "project", label: "Project", value: item.egregoreProjectId, shown: projectName || item.project, edit: {
      as: "choice", choices: [{ value: "", label: "No project" }, ...projects.map(({ id, name }) => ({ value: id, label: name }))],
      // A track belongs to one project: moving the ticket clears it, as the store does.
      save: (next) => ({ egregoreProjectId: next, project: projects.find(({ id }) => id === next)?.name ?? item.project,
        ...(next === item.egregoreProjectId ? {} : { trackId: null }) }) } },
    ...(item.egregoreProjectId && (own.length || item.trackId) ? [{ id: "track", label: "Track", value: item.trackId ?? "",
      shown: own.find(({ id }) => id === item.trackId)?.name ?? (item.trackId ? "Unknown track" : ""), edit: {
        as: "choice" as const, choices: [{ value: "", label: "No track" }, ...own.map(({ id, name }) => ({ value: id, label: name }))],
        save: (next: string) => ({ trackId: next || null }) } }] : []),
    text("dueDate", "Due", day, "date"),
    { id: "labels", label: "Label", value: tags.join(", "), edit: {
      as: "text", save: (next) => ({ labels: [...normalizeStringArray(next), ...item.labels.filter((label) => label.startsWith("type:"))] }) } },
    text("scheduledStart", "Starts", moment, "datetime-local"),
    text("scheduledEnd", "Ends", moment, "datetime-local"),
    { id: "estimate", label: "Estimate", value: item.estimateMinutes == null ? "" : String(item.estimateMinutes), shown: `${item.estimateMinutes} minutes`, edit: {
      as: "number", save: (next) => ({ estimateMinutes: next.trim() && Number.isFinite(Number(next)) ? Number(next) : null }) } },
    { ...meta("waiting_on", "Waiting on"), value: waitingOnLabel(item) },
    { ...meta("ui_part", "Part of the app"), shown: humanUiPartLabel(item.metadata.ui_part) },
    meta("asked_for", "Asked for", "long"),
    meta("out_of_scope", "Out of scope", "long"),
    text("branch", "Branch"),
    text("linkedPullRequest", "Pull request", link),
    text("repo", "Repository"),
    text("repoUrl", "Link to the repository", link),
    text("linkedIssue", "Outside link", link),
    text("linkedFile", "File"),
    ...(item.source === "linear" || item.linearKey || item.linearUrl ? [text("linearKey", "Linear key"), text("linearUrl", "Linear link", link)] : []),
    { id: "owner", label: "Done by", value: item.owner === "unassigned" ? "" : item.owner, shown: OWNER_LABEL[item.owner], edit: {
      as: "choice", choices: choices(OWNER_LABEL), save: (next) => ({ owner: next as ActionItem["owner"] }) } },
    { id: "executionMode", label: "Way of working", value: item.executionMode === "manual" ? "" : item.executionMode, shown: EXECUTION_LABEL[item.executionMode], edit: {
      as: "choice", choices: choices(EXECUTION_LABEL), save: (next) => ({ executionMode: next as ActionItem["executionMode"] }) } },
    { id: "source", label: "Comes from", value: item.source === "lens" ? "" : item.source, shown: SOURCE_LABEL[item.source], edit: {
      as: "choice", choices: choices(SOURCE_LABEL), save: (next) => ({ source: next as ActionItem["source"] }) } },
    { ...text("project", "Project tag"), id: "project-tag", value: item.project === projectName || item.project === item.egregoreProjectId ? "" : item.project },
    { id: "sessions", label: "Sessions", value: sessions.join(", "), shown: `${sessions.length} linked`, edit: {
      as: "text", save: (next) => ({ linkedSessionIds: normalizeStringArray(next) }) } },
  ];
}

function FieldValue({ field, mentionControl, onDone, onSave }: {
  field: Field;
  mentionControl?: CommentMentionControl | null;
  onDone: () => void;
  onSave: (patch: Patch) => Promise<void>;
}) {
  const [text, setText] = useState(field.value);
  const [state, setState] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const left = useRef(false);
  if (!field.edit || field.edit.as === "choice") return null;
  const { as, save } = field.edit;
  const finish = async () => {
    if (left.current) return;
    if (text.trim() === field.value.trim()) {
      left.current = true;
      onDone();
      return;
    }
    left.current = true;
    setState({ busy: true, error: null });
    try {
      await onSave(save(text));
      onDone();
    } catch (cause) {
      left.current = false;
      setState({ busy: false, error: backendRefusalText(cause) });
    }
  };
  const props = {
    autoFocus: true, "aria-label": field.label, value: text, disabled: state.busy, onBlur: () => void finish(),
    onKeyDown: (event: React.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        left.current = true;
        onDone();
      } else if (event.key === "Enter" && !event.nativeEvent.isComposing && (as !== "long" || event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        void finish();
      }
    },
  };
  return <span className="ticket-field-edit">
    {as === "long" ? (
      <MentionField
        rows={3}
        autoGrow={false}
        showStatus={false}
        autoFocus
        label={field.label}
        value={text}
        disabled={state.busy}
        control={mentionControl}
        onChange={(next) => setText(next)}
        onBlur={() => void finish()}
        onKeyDown={props.onKeyDown}
      />
    ) : <input type={as === "number" ? "text" : as} inputMode={as === "number" ? "numeric" : undefined} {...props} onChange={(event) => setText(event.target.value)} />}
    {state.error ? <span role="alert">Not saved: {state.error}</span> : null}
  </span>;
}

export function TicketFields({ item, projects, tracks, manager, onPatch, status, ownerPicker, reviewer, reviewerLabel = "Asked to review", reviewerPicker, madeBy, lastSeenAt }: {
  item: ActionItem;
  projects: readonly ProjectMeta[];
  tracks: readonly ActionTrack[];
  manager?: string;
  /** Absent: the fields are only read. */
  onPatch?: (patch: Patch) => Promise<void>;
  /** The menus the page's one line has too. */
  status: ReactNode;
  ownerPicker: ReactNode;
  reviewer?: string | null;
  reviewerLabel?: string;
  /** Who is asked to review it, or who will review it before review. */
  reviewerPicker?: ReactNode;
  madeBy?: string;
  /** When the last thing happened that is known of. */
  lastSeenAt?: number;
}) {
  const display = useTicketOwnerDisplay();
  const project = item.egregoreProjectId || null;
  const mentionControl = useDocumentNoteMentions(project).control;
  const [open, setOpen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setOpen(null); setError(null); }, [item.id]);
  const agent = item.assignee.type === "profile" ? item.assignee.id : "";
  const reminders = useIdleReminders(agent);
  const actor = (id: string) => formatActorDisplay(id, (known) => display(project, known)).name;
  const agentName = display(project, agent).name || agent;
  const fields = ticketFields(item, projects, tracks);
  const set = fields.filter(({ id, value }) => value || id === "project" || open === id);
  const unset = onPatch ? fields.filter((field) => !set.includes(field)) : [];
  const save = async (patch: Patch) => { await onPatch?.(patch); };
  // The board can serve a time to come for a ticket without an owner. That is no time to show.
  const changedAt = item.updatedAt <= Date.now() + 60_000 ? item.updatedAt : lastSeenAt;
  const row = (key: string, label: string, value: ReactNode) => <div key={key} className="ticket-field"><span>{label}</span><span>{value}</span></div>;
  const choice = (field: Field, trigger: ReactNode) => field.edit?.as === "choice" ? <DropdownMenu key={field.id}>
    <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
    <DropdownMenuContent align="start">
      {field.edit.choices.map(({ value, label }) => <DropdownMenuItem key={value} onSelect={() => {
        setError(null);
        if (field.edit?.as === "choice") save(field.edit.save(value)).catch((cause) => setError(backendRefusalText(cause)));
      }}><span className="lens-menu-indicator">{value === field.value ? <Check aria-hidden="true" size={14} /> : null}</span>{label}</DropdownMenuItem>)}
    </DropdownMenuContent>
  </DropdownMenu> : null;
  return <div className="ticket-fields" role="region" aria-label="Details">
    {row("status", "Status", status)}
    {row("owner", "Owner", ownerPicker)}
    {manager ? row("manager", "PM", <PersonChip name={manager} projectId={project} />) : null}
    {reviewerPicker ? row("reviewer", reviewerLabel, reviewerPicker)
      : reviewer ? row("reviewer", "Reviewed by", <PersonChip name={actor(reviewer)} projectId={project} />) : null}
    {set.map((field) => {
      if (!onPatch || !field.edit) return row(field.id, field.label, field.shown ?? field.value);
      if (open === field.id && field.edit.as !== "choice") return row(field.id, field.label,
        <FieldValue field={field} mentionControl={mentionControl} onDone={() => setOpen(null)} onSave={save} />);
      const shown = field.value ? field.shown ?? field.value : "No project";
      if (field.edit.as === "choice") return choice(field, <button type="button" className="ticket-field" aria-label={`${field.label}: change`}>
        <span>{field.label}</span><span>{shown}</span></button>);
      // The value can hold a link of its own, so the row itself is what is pressed.
      return <div key={field.id} className="ticket-field" onClick={(event) => {
        if (!(event.target as HTMLElement).closest("a, button")) setOpen(field.id);
      }}><button type="button" aria-label={`${field.label}: change`} onClick={() => setOpen(field.id)}>{field.label}</button><span>{shown}</span></div>;
    })}
    {item.jira ? row("jira", "Jira", <JiraChip sync={item.jira} />) : null}
    {changedAt ? row("changed", "Changed", <span title={new Date(changedAt).toLocaleString()}>{dayClock(changedAt)}</span>) : null}
    {row("made", "Made", <span title={new Date(item.createdAt).toLocaleString()}>{dayClock(item.createdAt)}{madeBy ? ` by ${actor(madeBy)}` : ""}</span>)}
    {row("stage", "Stage", <TicketStage item={item} />)}
    {project ? row("guides", "Guides", <ProjectCoverageDoor scope={{ project_id: project, ticket_id: item.id }} />) : null}
    {error ? <p role="alert">Not saved: {error}</p> : null}
    {unset.length ? <><h4>Not set. Press one to fill it in</h4><div className="ticket-unset">{unset.map((field) => {
      const word = <button key={field.id} type="button" onClick={field.edit?.as === "choice" ? undefined : () => setOpen(field.id)}>{field.label}</button>;
      return field.edit?.as === "choice" ? choice(field, word) : word;
    })}</div></> : null}
    {reminders ? <><h4>Reminders</h4><button type="button" className="ticket-field" disabled={!reminders.ready && !reminders.failed}
      onClick={reminders.failed ? reminders.again : reminders.toggle}>
      <span>When idle</span>
      <span>{reminders.failed ? "Lens could not read this. Try again" : reminders.paused ? said(item.egregoreProjectId, `${agentName} is not reminded, of any ticket`) : `${agentName} is reminded`}</span>
    </button></> : null}
    {item.lastAgentStatus || item.lastAgentError || item.runId || item.sessionId ? <>
      <h4>For looking into trouble</h4>
      {item.lastAgentStatus || item.lastAgentError ? row("run", "Last run", [item.lastAgentStatus, item.lastAgentError || "no error"].filter(Boolean).join(", ")) : null}
      {item.runId ? row("run-kept", "Its run", <span>kept</span>) : null}
      {item.sessionId ? row("session-kept", "Its session", <span>kept</span>) : null}
      {(item.runId || item.sessionId) ? row(
        "support-details",
        "Support details",
        <button
          type="button"
          className="lens-button lens-button-ghost lens-button-sm"
          onClick={() => {
            const details = formatSupportDetails([
              ["Run ID", item.runId],
              ["Session ID", item.sessionId],
            ]);
            if (details) void navigator.clipboard?.writeText?.(details);
          }}
        >
          Copy details
        </button>,
      ) : null}
      {item.archivedBy ? row("archived", "Archived by", actor(item.archivedBy)) : null}
    </> : null}
  </div>;
}
