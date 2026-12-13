import { flushSync } from "react-dom";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Bug, ListTodo, Plus, Sparkles } from "lucide-react";
import type { ExtensionSurfaceRenderProps } from "@/ports";
import { Button, Input } from "@/ui/design/primitives";
import { useOpenTaskTabOptional, useProjectCommentDelivery } from "@/ui/extensions/host";
import { boardIntentCurrent, captureBoardIntent, dispatchBoardGesture, isOpen, useActionColumns, type BoardIntent } from "./actionBoardColumns";
import { EMPTY_DRAFT, PRIORITY_LABEL, linkedTicketOwners, normalizeAssignee, projectTracks, ticketOwnerDisplay, type DraftAction } from "./actionBoardModel";
import { backendRefusalText, createActionBoardItem, gestureVisit, projectTabBoardScope, useActionBoardTracks, usePersistentActionItems } from "./actionBoardStore";
import { PriorityGlyph } from "./ActionBoardShared";
import { openTicket } from "./actionBoardTicketOpen";
import "./action-board-creation.css";

type TicketFields = Pick<DraftAction, "title"> & Partial<Pick<DraftAction,
  "description" | "status" | "priority" | "labels" | "assignee" | "parent_id" | "trackId" | "kind" | "idea">>;

export function createBoardTicket(intent: BoardIntent, project: string, fields: TicketFields) {
  return dispatchBoardGesture(intent, () => {
    const owner = gestureVisit(intent);
    const now = Date.now();
    return createActionBoardItem({
      ...EMPTY_DRAFT, status: "", ...fields, title: fields.title.trim(), project,
      egregoreProjectId: intent.scope, id: crypto.randomUUID(), createdAt: now, updatedAt: now,
    }, owner.door, owner);
  });
}

const typeMarks: Record<string, ReactNode> = {
  Bug: <Bug aria-hidden="true" />, Feature: <Sparkles aria-hidden="true" />, Task: <ListTodo aria-hidden="true" />,
};

function Picks({ name, values, selected, onPick, mark }: {
  name: string;
  values: readonly string[];
  selected: readonly string[];
  mark?(value: string): ReactNode;
  onPick(value: string): void;
}) {
  return <fieldset className="lens-board-new-picks"><legend>{name}</legend>
    {values.map(value => <button key={value} type="button" aria-pressed={selected.includes(value)}
      onClick={() => onPick(value)}>{mark?.(value)}{value}</button>)}
  </fieldset>;
}

export function ActionBoardNewSurface({ contract }: ExtensionSurfaceRenderProps) {
  const { projectId, project, trackId } = contract.params;
  return <TicketForm key={JSON.stringify([projectId, trackId])} scope={String(projectId || "")} project={String(project || "")}
    initialTrack={String(trackId || "")} close={contract.actions.close} />;
}

function TicketForm({ scope, project, initialTrack, close }: {
  scope: string; project: string; initialTrack: string; close(): void;
}) {
  const [items] = usePersistentActionItems();
  const { tracks } = useActionBoardTracks(Boolean(scope));
  const columns = useActionColumns(scope);
  const delivery = useProjectCommentDelivery({ projectId: scope || null, assigneeId: null });
  const projectItems = items.filter(item => (item.egregoreProjectId || "") === scope);
  // Ideas hold no subtasks (ruling 3): only records on the board can be a story.
  const parents = projectItems.filter(item => !item.parent_id && !item.idea && isOpen(item));
  const tags = [...new Set(projectItems.flatMap(item => item.labels).filter(tag => !tag.startsWith("type:")))].sort();
  const assignees = new Map<string, DraftAction["assignee"]>();
  const ownerCounts = new Map<string, number>();
  function offer(owner: DraftAction["assignee"]) {
    const key = JSON.stringify([owner.type, owner.id]);
    if (!owner.id || assignees.has(key)) return;
    assignees.set(key, owner);
    ownerCounts.set(owner.id, (ownerCounts.get(owner.id) ?? 0) + 1);
  }
  // T-981 r2: a linked agent is given the task by its exact target id (the comment owner's
  // key), shown by its name; an older assignee stored by that same name is not offered twice.
  const linkedOwners = linkedTicketOwners(delivery?.targets ?? []);
  const linkedNames = new Set(linkedOwners.map((owner) => owner.label));
  for (const item of projectItems) {
    if (!(item.assignee.type === "user" && linkedNames.has(item.assignee.id))) offer(item.assignee);
  }
  for (const owner of linkedOwners) offer(normalizeAssignee(owner.id));
  // A profile or squad that reads like another choice is told apart by its kind.
  const shown = (owner: DraftAction["assignee"]) => owner.type === "user" ? ticketOwnerDisplay(linkedOwners, owner.id).name : owner.id;
  const shownCounts = new Map<string, number>();
  for (const owner of assignees.values()) shownCounts.set(shown(owner), (shownCounts.get(shown(owner)) ?? 0) + 1);
  const choices = [...assignees].map(([key, owner]) => ({
    key,
    label: owner.type !== "user" && (ownerCounts.get(owner.id)! > 1 || shownCounts.get(shown(owner))! > 1)
      ? `${owner.id} (${owner.type})`
      : shown(owner),
  })).sort((a, b) => a.label.localeCompare(b.label));
  const [intent] = useState(() => captureBoardIntent(scope, ""));
  const [type, setType] = useState("task");
  const [priority, setPriority] = useState<DraftAction["priority"]>("medium");
  const [chosenTags, setChosenTags] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [trackId, setTrackId] = useState(initialTrack);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [error, setError] = useState("");
  const open = useOpenTaskTabOptional();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const value = (key: string) => String(data.get(key) ?? "").trim();
    if (!value("title") || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      const ticket = await createBoardTicket(intent, project, {
        title: value("title"), description: String(data.get("description") || ""), priority, status,
        labels: [`type:${type}`, ...chosenTags], assignee: assignees.get(value("assignee")) ?? EMPTY_DRAFT.assignee,
        parent_id: value("parent") || null, trackId: value("track") || null,
      });
      if (mounted.current && boardIntentCurrent(intent)) {
        projectTabBoardScope(scope).selection.write(ticket.id);
        // Finish removing the form before opening another surface in the same rail.
        flushSync(close);
        if (openTicket(ticket.id, "rail") === "fallback" && ticket.ref) open?.(ticket.ref);
      }
    } catch (reason) {
      if (mounted.current) setError(backendRefusalText(reason));
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return <form aria-label="New ticket" className="lens-board-new-form" onSubmit={submit}
    onKeyDown={event => { if (event.key === "Escape" && !saving.current && !event.defaultPrevented) close(); }}>
    <label>Title<Input name="title" placeholder="What needs doing?" autoFocus required /></label>
    <label>Description<textarea name="description" placeholder="Markdown supported" rows={3} /></label>
    <Picks name="Type" mark={value => typeMarks[value]} values={["Bug", "Feature", "Task"]} selected={[type[0].toUpperCase() + type.slice(1)]}
      onPick={value => setType(value.toLowerCase())} />
    <Picks name="Priority" mark={value => <PriorityGlyph priority={value.toLowerCase() as DraftAction["priority"]} quiet />}
      values={["Urgent", "High", "Medium", "Low"]} selected={[PRIORITY_LABEL[priority]]}
      onPick={value => setPriority(value.toLowerCase() as DraftAction["priority"])} />
    <div className="lens-board-new-pair">
      <label>Status<select value={status || columns.fallback_id} onChange={event => setStatus(event.target.value)}>
        {columns.columns.map(column => <option key={column.id} value={column.id}>{column.name}</option>)}
      </select></label>
      <label>Assignee<select name="assignee"><option value="">Unassigned</option>
        {choices.map(choice => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
      </select></label>
    </div>
    <div className="lens-board-new-pair">
      <label>Parent ticket<select name="parent"><option value="">None</option>
        {parents.map(parent => <option key={parent.id} value={parent.id}>{parent.ref} {parent.title}</option>)}
      </select></label>
      <label>Track<select name="track" value={trackId} onChange={event => setTrackId(event.target.value)}><option value="">No track</option>
        {projectTracks(tracks, scope).map(track => <option key={track.id} value={track.id}>{track.name}</option>)}
      </select></label>
    </div>
    <Picks name="Tags" values={tags} selected={chosenTags}
      onPick={tag => setChosenTags(current => current.includes(tag) ? current.filter(value => value !== tag) : [...current, tag])} />
    {error && <p role="alert">{error}</p>}
    <div className="lens-board-new-actions">
      <Button type="button" variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
      <Button type="submit" variant="primary" disabled={busy}>Create</Button>
    </div>
  </form>;
}

export type QuickCreate = (title: string, intent: BoardIntent) => Promise<unknown>;

export function QuickAddButton({ name, open, onToggle }: { name: string; open: boolean; onToggle(): void }) {
  return <button type="button" className="lens-board-quick-add-btn" aria-label={`Add a ticket to ${name}`}
    aria-expanded={open} title={`Add a ticket to ${name}`} onClick={event => { event.stopPropagation(); onToggle(); }}>
    <Plus aria-hidden="true" size={14} />
  </button>;
}

export function QuickAddForm({ intent, create, onClose }: { intent: BoardIntent; create: QuickCreate; onClose(): void }) {
  const [title, setTitle] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const saving = useRef(false);
  return <form className="lens-board-quick-form" onSubmit={async event => {
    event.preventDefault();
    if (!title.trim() || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      await create(title.trim(), intent);
      setTitle("");
      input.current?.focus();
    } catch (reason) {
      setError(backendRefusalText(reason));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }}>
    <Input ref={input} aria-label="New ticket title" placeholder="Ticket title" autoFocus readOnly={busy} value={title}
      onChange={event => setTitle(event.target.value)}
      onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }} />
    <small>Enter adds · Esc cancels</small>
    {error && <span role="alert">{error}</span>}
  </form>;
}
