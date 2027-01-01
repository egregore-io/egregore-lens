import { flushSync } from "react-dom";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ChevronRight, ClipboardList, Columns3, Flag, Layers, Monitor, Plus, Tag, User } from "lucide-react";
import type { ExtensionSurfaceRenderProps } from "@/ports";
import { Button, Input, Textarea } from "@/ui/design/primitives";
import { captureIntoEmpty, checkActionItemDuplicates, useCommentVoice, useOpenTaskTabOptional, useProjectCommentDelivery } from "@/ui/extensions/host";
import type { ActionItemCheckDuplicatesResult, ActionItemDedupeResolution, ActionItemDuplicateMatch, ActionItemLinkKind } from "@/runtime/types/projects";
import { usePhoneBoard } from "./usePhoneBoard";
import { itemTypes, mentionsUI, similarTitles, suggestSplit, titleProblem, type NewItemType } from "./createItemRules";
import { useActionBoardProjects } from "./actionBoardProjectsSource";
import { boardIntentCurrent, captureBoardIntent, dispatchBoardGesture, isOpen, useActionColumns, type BoardIntent } from "./actionBoardColumns";
import { EMPTY_DRAFT, PRIORITY_LABEL, linkedTicketOwners, normalizeAssignee, projectTracks, ticketOwnerDisplay, type DraftAction } from "./actionBoardModel";
import { backendRefusalText, createActionBoardItem, gestureVisit, projectTabBoardScope, useActionBoardTracks, usePersistentActionItems } from "./actionBoardStore";
import { PriorityGlyph } from "./ActionBoardShared";
import { BoardLinkPicker } from "./BoardLinkPicker";
import type { CreateLink } from "./actionBoardModel";
import { openTicket } from "./actionBoardTicketOpen";
import { PhoneTicketForm } from "./PhoneTicketForm";
import "./action-board-creation.css";
import { said, wordOf, type BoardWord } from "@/lib/boardWord";

type TicketFields = Pick<DraftAction, "title" | "metadata"> & Partial<Pick<DraftAction,
  "source" | "description" | "status" | "priority" | "labels" | "assignee" | "reviewerId" | "parent_id" | "trackId" | "kind" | "idea" | "acceptance_criteria">>;

export function createBoardTicket(
  intent: BoardIntent,
  project: string,
  fields: TicketFields,
  links: readonly CreateLink[] = [],
  dedupeResolution?: ActionItemDedupeResolution | null,
) {
  return dispatchBoardGesture(intent, () => {
    const owner = gestureVisit(intent);
    const now = Date.now();
    return createActionBoardItem({
      ...EMPTY_DRAFT, status: "", ...fields, title: fields.title.trim(), project,
      egregoreProjectId: intent.scope, id: crypto.randomUUID(), createdAt: now, updatedAt: now,
    }, owner.door, owner, links, dedupeResolution);
  });
}

function parseBlockedDedupePayload(err: unknown): ActionItemDuplicateMatch[] | null {
  const text = err instanceof Error ? err.message : String(err ?? "");
  const idx = text.indexOf("PAYLOAD:");
  if (idx < 0 || !text.includes("duplicate_ticket_blocked")) return null;
  try {
    const parsed = JSON.parse(text.slice(idx + "PAYLOAD:".length));
    return Array.isArray(parsed?.matches) ? (parsed.matches as ActionItemDuplicateMatch[]) : null;
  } catch {
    return null;
  }
}

function AskedFor({ initial }: { initial: string }) {
  const phone = usePhoneBoard();
  const Voice = useCommentVoice();
  const [value, change] = useState(initial);
  const [preview, setPreview] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  return <div className="lens-board-request">
    <label>Asked for<Textarea bare name="asked_for" ref={field} rows={1} value={value}
      onChange={e => change(e.target.value)} placeholder={preview || "Who asked, and when?"} /></label>
    {phone && Voice && !value && <Voice fallback={<></>} capture={captureIntoEmpty(() => field.current, setPreview, change)} />}
  </div>;
}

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
  const { projectId, trackId, followUpOf, source } = contract.params;
  return <TicketForm key={JSON.stringify([projectId, trackId, followUpOf, source])} initial={contract.params} close={contract.actions.close} />;
}

function TicketForm({ initial, close }: {
  initial: ExtensionSurfaceRenderProps["contract"]["params"]; close(): void;
}) {
  const seed = (key: string) => typeof initial[key] === "string" ? initial[key] : "";
  const [scope, setScope] = useState(seed("projectId"));
  const { projects } = useActionBoardProjects();
  const project = projects.find(p => p.id === scope)?.name ?? (scope === seed("projectId") ? seed("project") : "");
  const phone = usePhoneBoard();
  const [rows] = usePersistentActionItems();
  const items = useMemo(() => rows.filter(item => item.metadata?.workShape !== "general"), [rows]);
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
  // a linked agent is given the task by its exact target id (the comment owner's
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
  const [original] = useState(() => captureBoardIntent(scope, ""));
  const intent = { ...original, scope };
  const [type, setType] = useState<NewItemType>(() => itemTypes.find(t => t.toLowerCase() === seed("type").toLowerCase()) ?? "Feature");
  const [title, setTitle] = useState(seed("title"));
  const [story, setStory] = useState(seed("description"));
  const [acceptance, setAcceptance] = useState(seed("acceptance_criteria"));
  const [ui, setUi] = useState("");
  const [optionCount, setOptionCount] = useState(2);
  const idea = type === "Idea", decision = type === "Decision";
  const [links, setLinks] = useState<CreateLink[]>(() => seed("followUpOf") ? [
    { kind: "follow_up_of", toType: "item", toRef: seed("followUpOf") },
  ] : []);
  const picker = <BoardLinkPicker items={items} scope={scope} allowParent={!idea} links={links}
    sources={story.match(/(?:https?:\/\/|\/)[^\s<>()]+/gi) ?? []}
    onAdd={link => setLinks(list => [...list, link])}
    onRemove={link => setLinks(list => list.filter(row => row !== link))}/>;
  const needsProject = !decision && !projects.some(p => p.id === scope && p.name.trim());
  const typedTitle = title.replace(/^idea:\s*/i, "").trim();
  const finalTitle = idea ? "Idea: " + typedTitle : title.trim();
  const lint = titleProblem(idea && !typedTitle ? "" : finalTitle);
  const similar = useMemo(() => similarTitles(title, items), [title, items]);
  const [dedupeCheck, setDedupeCheck] = useState<ActionItemCheckDuplicatesResult | null>(null);
  const [dedupeAction, setDedupeAction] = useState<"create_distinct" | "add_update" | "link_and_create">("create_distinct");
  const [dedupeTargetId, setDedupeTargetId] = useState<string>("");
  const [dedupeLinkKind, setDedupeLinkKind] = useState<ActionItemLinkKind>("relates_to");
  useEffect(() => {
    if (idea || decision || title.trim().length < 4) {
      setDedupeCheck(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void checkActionItemDuplicates({
        title: title.trim(),
        description: story.trim(),
        project_id: scope,
        limit: 5,
      })
        .then((res) => {
          if (cancelled) return;
          setDedupeCheck(res);
          if (res.matches.length > 0) {
            setDedupeTargetId((prev) =>
              res.matches.some((m) => m.item_id === prev) ? prev : res.matches[0].item_id,
            );
            if (res.matches[0].classification === "possible_regression") {
              setDedupeLinkKind("regression_of");
            }
          }
        })
        .catch(() => {
          if (!cancelled) setDedupeCheck(null);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [idea, decision, title, story, scope]);
  const questionScope = ui === "No UI" && mentionsUI(title + " " + story);
  const planned = columns.columns.filter(c => c.kind === "not_started" && (c.id === "todo" || c.id === "backlog"));
  const [priority, setPriority] = useState<DraftAction["priority"]>("medium");
  const [chosenTags, setChosenTags] = useState<string[]>([]);
  const [status, setStatus] = useState("");
  const [trackId, setTrackId] = useState(seed("trackId"));
  const plannedStatus = status || planned.find(c => c.id === "backlog")?.id || planned[0]?.id;
  const near = useRef<HTMLDetailsElement>(null);
  const reason = useRef<HTMLInputElement>(null);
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
    if (saving.current || lint || needsProject) return;
    const backendMatches = dedupeCheck?.matches ?? [];
    const hasStrongBlock = Boolean(dedupeCheck?.blocked);
    let dedupeResolution: ActionItemDedupeResolution | null = null;
    if (!decision && !idea && backendMatches.length > 0 && (hasStrongBlock || dedupeAction !== "create_distinct")) {
      if (dedupeAction === "add_update") {
        const targetId = dedupeTargetId || backendMatches[0].item_id;
        dedupeResolution = { action: "add_update", target_item_id: targetId, reason: value("duplicate_reason") };
      } else if (dedupeAction === "link_and_create") {
        const targetId = dedupeTargetId || backendMatches[0].item_id;
        dedupeResolution = { action: "link_and_create", target_item_id: targetId, link_kind: dedupeLinkKind };
      } else if (hasStrongBlock) {
        const distinctReason = value("duplicate_reason");
        if (distinctReason.length < 8) {
          if (near.current) near.current.open = true;
          reason.current?.focus();
          return setError("Likely duplicate found: choose Add update, Link & create, or explain why this is distinct (at least 8 characters).");
        }
        dedupeResolution = { action: "create_distinct", reason: distinctReason };
      }
    } else if (similar.length && !value("duplicate_reason")) {
      if (near.current) near.current.open = true;
      reason.current?.focus();
      return setError("Explain why this needs a separate item.");
    }
    if (!decision && !idea) {
      if (!ui) return setError("Choose the UI part before creating this item.");
      if (questionScope && !value("confirm")) return setError("Confirm whether this affects the UI.");
    }
    if (!decision && !planned.some(c => c.id === plannedStatus))
      return setError("Choose Backlog or To do before creating this item.");
    if (trackId && !projectTracks(tracks, scope).some(t => t.id === trackId))
      return setError("Choose a current track or remove the selection.");
    if (!decision && links.some(link => link.kind === "sub_task_of" && !parents.some(p => p.id === link.toRef)))
      return setError(said(scope, "Choose a current parent ticket."));
    saving.current = true;
    setBusy(true);
    setError("");
    try {
      if (decision) {
        const linked = projectItems.find(item => !item.idea && item.id === value("decides"));
        const options = Array.from({ length: optionCount }, (_, i) => ({ label: value("option" + i) }));
        if (!linked || !value("question") || options.some(o => !o.label) ||
            new Set(options.map(o => o.label.toLowerCase())).size !== options.length)
          return setError(said(scope, "Enter a question, distinct options and a ticket this decision settles."));
        await dispatchBoardGesture(intent, () => gestureVisit(intent).door.createDecision({
          project_id: scope || undefined, track_id: trackId || undefined, title: finalTitle,
          context: [value("question"), value("duplicate_reason") && "Filed separately: " + value("duplicate_reason")].filter(Boolean).join("\n\n"),
          options, recommended_key: "a", linked_ticket_id: linked.id,
        }));
        if (mounted.current && boardIntentCurrent(intent)) close();
        return;
      }
      const metadata: DraftAction["metadata"] = { ticketType: type.toLowerCase() };
      for (const key of ["duplicate_reason", "asked_for", "out_of_scope", "steps_to_reproduce",
        "expected", "actual", "build", "regression", "last_good_build", "workaround"]) {
        if (value(key)) metadata[key] = value(key);
      }
      if (idea) metadata.idea_stage = "Idea";
      else metadata.ui_part = ui;
      const chosenAssignee = assignees.get(value("assignee")) ?? EMPTY_DRAFT.assignee;
      const chosenReviewer = value("reviewer");
      if (!idea && chosenReviewer && chosenAssignee.id && chosenReviewer === chosenAssignee.id) {
        return setError("The agent that did the work cannot be asked to review it.");
      }
      const ticket = await createBoardTicket(intent, project, {
        title: finalTitle, source: seed("source") === "linear" ? "linear" : "lens", status: plannedStatus, trackId: trackId || null, metadata,
        ...(idea ? { idea: true, description: value("words"), priority: "none" as const } : {
          description: story, priority, acceptance_criteria: acceptance,
          labels: [`type:${type.toLowerCase()}`, ...chosenTags], assignee: chosenAssignee,
          ...(chosenReviewer ? { reviewerId: chosenReviewer } : {}),
        }),
      }, links, dedupeResolution);
      if (mounted.current && boardIntentCurrent(intent)) {
        projectTabBoardScope(scope).selection.write(ticket.id);
        // Finish removing the form before opening another surface in the same rail.
        flushSync(close);
        if (!phone && !idea && openTicket(ticket.id, "rail") === "fallback" && ticket.ref) open?.(ticket.ref);
      }
    } catch (reasonErr) {
      const blockedMatches = parseBlockedDedupePayload(reasonErr);
      if (mounted.current && blockedMatches && blockedMatches.length > 0) {
        setDedupeCheck({
          mode: dedupeCheck?.mode ?? "lexical_fallback",
          model_id: dedupeCheck?.model_id ?? "",
          verdict: "block",
          blocked: true,
          strong_threshold: 0.78,
          medium_threshold: 0.6,
          matches: blockedMatches,
        });
        setDedupeTargetId((prev) => prev || blockedMatches[0].item_id);
        setError("Likely duplicate found: choose Add update, Link & create, or enter a distinct reason below.");
      } else if (mounted.current) {
        setError(backendRefusalText(reasonErr));
      }
    } finally {
      saving.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  // The parts of the form. The computer and the phone put them in a different order.
  const projectPick = <select required={!decision} aria-label="Project" value={scope} onChange={event => {
    setScope(event.target.value);
    setLinks(list => list.filter(link => link.kind !== "sub_task_of"));
    setTrackId("");
    setStatus("");
    setChosenTags([]);
  }}>
    <option value="">{decision ? "No project" : "Choose a project"}</option>
    {scope && !projects.some(p => p.id === scope) && <option value={scope}>{project}</option>}
    {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
  </select>;
  const trackPick = <select aria-label="Track" name="track" value={trackId} onChange={event => setTrackId(event.target.value)}>
  <option value="">No track</option>
  {projectTracks(tracks, scope).map(track => <option key={track.id} value={track.id}>{track.name}</option>)}
</select>;
  const typePick = <select aria-label="Type" value={type} onChange={event => {
    setType(event.target.value as NewItemType);
    if (event.target.value === "Idea") setLinks(list => list.filter(link => link.kind !== "sub_task_of"));
  }}>
    {itemTypes.map(name => <option key={name}>{name}</option>)}
  </select>;
  const duplicates = !idea && !decision && dedupeCheck && dedupeCheck.matches.length > 0 ? (
    <details open={dedupeCheck.blocked} ref={near}>
      <summary>
        {dedupeCheck.blocked ? "Likely duplicate" : said(scope, "Similar tickets")} ({dedupeCheck.matches.length})
        {dedupeCheck.mode === "hybrid" ? " · semantic + lexical" : " · lexical"}
      </summary>
      <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
        {dedupeCheck.matches.slice(0, 3).map((m) => (
          <label key={m.item_id} style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12 }}>
            <input
              type="radio"
              name="dedupe_target"
              checked={(dedupeTargetId || dedupeCheck.matches[0].item_id) === m.item_id}
              onChange={() => setDedupeTargetId(m.item_id)}
            />
            <span>
              {m.ref && <span className="lens-new-match">{m.ref}</span>}{" "}
              <strong>{m.title}</strong>{" "}
              <span style={{ opacity: 0.75 }}>
                [{m.classification.replace("_", " ")} · {Math.round(m.score * 100)}% · {m.status}]
                {m.via_archived_ref ? ` (via archived ${m.via_archived_ref})` : ""}
                {m.shared_anchors.length > 0 ? ` · anchors: ${m.shared_anchors.join(", ")}` : ""}
              </span>
            </span>
          </label>
        ))}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
          <label style={{ fontSize: 12 }}>
            <input type="radio" name="dedupe_action" checked={dedupeAction === "add_update"} onChange={() => setDedupeAction("add_update")} />{" "}
            Add update to existing
          </label>
          <label style={{ fontSize: 12 }}>
            <input type="radio" name="dedupe_action" checked={dedupeAction === "link_and_create"} onChange={() => setDedupeAction("link_and_create")} />{" "}
            Link &amp; create
          </label>
          <label style={{ fontSize: 12 }}>
            <input type="radio" name="dedupe_action" checked={dedupeAction === "create_distinct"} onChange={() => setDedupeAction("create_distinct")} />{" "}
            Create distinct
          </label>
        </div>
        {dedupeAction === "link_and_create" && (
          <label style={{ fontSize: 12 }}>
            Link kind{" "}
            <select value={dedupeLinkKind} onChange={(e) => setDedupeLinkKind(e.target.value as ActionItemLinkKind)}>
              <option value="relates_to">Relates to</option>
              <option value="regression_of">Regression of</option>
              <option value="supersedes">Supersedes</option>
              <option value="duplicates">Duplicates</option>
            </select>
          </label>
        )}
        {dedupeAction === "create_distinct" && (
          <label>
            Why file separately?
            <input ref={reason} name="duplicate_reason" placeholder="Describe what makes this distinct (min 8 chars)" />
          </label>
        )}
      </div>
    </details>
  ) : similar.length > 0 && <details key={similar.map(item => item.id).join(",")} ref={near}>
    <summary>Similar {wordOf(scope)}{similar.length > 1 ? "s" : ""} {similar.map(item =>
      <span key={item.id}>{item.ref && <span className="lens-new-match">{item.ref}</span>} {item.title} </span>)}</summary>
    <label>Why file separately?<input ref={reason} name="duplicate_reason" placeholder="Describe what’s different" /></label>
  </details>;
  const special = idea ? <section>
    <label>Operator’s words<textarea name="words" rows={2} placeholder="What’s the idea?" /></label>
    {picker}
  </section> : decision ? <section>
    <label>Question<textarea name="question" rows={1} required placeholder="What needs deciding?" /></label>
    {Array.from({ length: optionCount }, (_, i) =>
      <label key={i}>{i === 0 ? "Recommended option" : i === 1 ? "Alternative" : "Option " + (i + 1)}
        <input name={"option" + i} required placeholder={i ? "Another option" : "First choice"} />
      </label>)}
    {optionCount < 4 && <Button type="button" size="sm" variant="ghost" onClick={() => setOptionCount(n => n + 1)}>
      <Plus aria-hidden /> Add option
    </Button>}
    <label>Decides<select key={scope} name="decides" required>
      <option value="">{said(scope, "Choose a ticket")}</option>
      {projectItems.filter(t => !t.idea).map(t => <option key={t.id} value={t.id}>{t.ref} {t.title}</option>)}
    </select></label>
  </section> : null;
  const further = <>
    {suggestSplit(story, acceptance) && <p>Consider splitting this work into subtasks and linking a plan.</p>}
    {type === "Bug" && <>
      <label>Steps to reproduce<textarea rows={1} name="steps_to_reproduce" placeholder="Where does it fail?" /></label>
      <label>Expected<textarea rows={1} name="expected" placeholder="What should happen?" /></label>
      <label>Actual<textarea rows={1} name="actual" placeholder="What happened instead?" /></label>
      <details><summary>Build and regression</summary>
        <label>Build<input name="build" /></label>
        <label>Regression<input name="regression" /></label>
        <label>Last good build<input name="last_good_build" /></label>
        <label>Workaround<input name="workaround" /></label>
      </details>
    </>}
    {picker}
    <details><summary>Out of scope</summary>
      <label>Out of scope<input name="out_of_scope" placeholder="What can wait?" /></label>
    </details>
  </>;
  const statusPick = <select value={plannedStatus || ""} onChange={e => setStatus(e.target.value)}>
    {planned.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
  </select>;
  const ownerPick = <select name="assignee"><option value="">Unassigned</option>
    {choices.map(choice => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
  </select>;
  const reviewerPick = <select name="reviewer">
    <option value="">Project default</option>
    <option value="you">You</option>
    {linkedOwners.map(owner => <option key={owner.id} value={owner.id}>{owner.label}</option>)}
  </select>;
  const tagPicks = tags.length > 0 && <Picks name="Tags" values={tags} selected={chosenTags}
    onPick={tag => setChosenTags(current => current.includes(tag) ? current.filter(value => value !== tag) : [...current, tag])} />;
  const confirmPart = questionScope && <label key={title + "\n" + story} className="lens-new-check">
    <input name="confirm" type="checkbox" />Confirm no UI changes
  </label>;
  const partHint = <small data-needs-design={!!ui && ui !== "No UI" || undefined}>{!ui ? "Choose the UI part to save." : ui !== "No UI" ? "An approved mock-up is required before work starts."
    : questionScope ? "The title or story mentions an on-screen control. Check the UI scope." : "No mock-up required."}</small>;
  const says = busy ? "Creating…" : null;
  if (phone) return <PhoneTicketForm word={idea ? "idea" : decision ? "decision" : wordOf(scope)} busy={busy} ready={Boolean(typedTitle) && !needsProject}
    onSubmit={submit} onChange={() => setError("")}
    title={{ value: title.replace(/^idea:\s*/i, ""), onChange: next => setTitle(next) }}
    about={special ? null : { value: story, onChange: setStory }}
    notes={<>{title && lint && <p role="alert">{lint}</p>}{duplicates}</>}
    rows={[
      { id: "project", label: "Project", icon: <Layers />, pick: projectPick },
      ...(scope && projectTracks(tracks, scope).length ? [{ id: "track", label: "Track", icon: <Columns3 />, pick: trackPick }] : []),
      ...(special ? [] : [{ id: "owner", label: "Who does it", icon: <User />, pick: ownerPick },
        { id: "reviewer", label: "Reviewer", icon: <User />, pick: reviewerPick }]),
      { id: "kind", label: "Kind", icon: <Tag />, pick: typePick },
      ...(special ? [] : [
        { id: "part", label: "On the screen", icon: <Monitor />, pick: <select aria-label="UI part" value={ui} onChange={event => { setUi(event.target.value); setError(""); }}>
          <option value="">Choose</option><option value="UI">Yes</option><option value="No UI">No</option><option value="Both">In part</option>
        </select> },
        { id: "priority", label: "Priority", icon: <Flag />, pick: <select aria-label="Priority" value={priority} onChange={event => setPriority(event.target.value as DraftAction["priority"])}>
          {(["urgent", "high", "medium", "low"] as const).map(id => <option key={id} value={id}>{PRIORITY_LABEL[id]}</option>)}
        </select> },
        { id: "status", label: "Starts in", icon: <ClipboardList />, pick: statusPick },
      ]),
    ]}
    problem={error && <p role="alert">{error}</p>} says={says ?? (needsProject ? "Choose a project first." : ui ? partHint : null)}>
    {special ?? <>
      {confirmPart}
      <label>Turn over when<Textarea bare rows={1} placeholder="What will prove this works?" value={acceptance} onChange={e => setAcceptance(e.target.value)} /></label>
      <AskedFor initial={seed("asked_for")} />
      {further}
      {tagPicks}
    </>}
  </PhoneTicketForm>;
  return <form aria-label="New item" className="lens-board-new-form" onSubmit={submit}
    onChange={() => setError("")}
    onKeyDown={event => { if (event.key === "Escape" && !saving.current && !event.defaultPrevented) close(); }}>
    <header className="lens-new-path">
      <Columns3 aria-hidden="true" /> Action Board <ChevronRight aria-hidden="true" /> <strong>New item</strong>
    </header>
    <fieldset className="lens-new-fields" disabled={busy}>
      <div className="lens-new-bar">
        {(!decision || scope || projects.length > 0) && <div className="lens-new-scope">
          {projectPick}
          {scope && <> / {trackPick}</>}
        </div>}
        {typePick}
      </div>
      <Textarea bare aria-label="Title" className="lens-new-title" name="title" value={idea ? "Idea: " + title.replace(/^idea:\s*/i, "") : title}
        onChange={e => setTitle(idea ? e.target.value.replace(/^idea:\s*/i, "") : e.target.value)}
        placeholder="What needs doing?" rows={1} autoFocus required />
      {title && lint && <p role="alert">{lint}</p>}
      {duplicates}
      <div className="lens-new-body">
        {special ?? <>
          <section>
            <label>Story<Textarea bare rows={2} placeholder="Describe what needs to change" value={story}
              onChange={e => setStory(e.target.value)} /></label>
            <label>Turn over when<Textarea bare rows={2} placeholder="What will prove this works?" value={acceptance}
              onChange={e => setAcceptance(e.target.value)} /></label>
            {further}
            <details key={scope}><summary>Assignment and planning</summary>
              <Picks name="Priority" mark={value => <PriorityGlyph priority={value.toLowerCase() as DraftAction["priority"]} />}
                values={["Urgent", "High", "Medium", "Low"]} selected={[PRIORITY_LABEL[priority]]}
                onPick={value => setPriority(value.toLowerCase() as DraftAction["priority"])} />
              <label>Status{statusPick}</label>
              <label>Assignee{ownerPick}</label>
              <label>Reviewer{reviewerPick}</label>
              {tagPicks}
            </details>
          </section>
          <aside>
            <AskedFor initial={seed("asked_for")} />
            <Picks name="UI part" values={["UI", "No UI", "Both"]} selected={[ui]} onPick={value => {
              setUi(value);
              setError("");
            }} />
            {confirmPart}
            {partHint}
          </aside>
        </>}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="lens-board-new-actions">
        <span role="status">{says ?? "Draft"}</span>
        <Button type="button" variant="ghost" onClick={close}>Cancel</Button>
        {needsProject && <span role="status">Select a named project to create a ticket.</span>}
        <Button type="submit" variant="primary" disabled={!typedTitle || needsProject}>Create item</Button>
      </div>
    </fieldset>
  </form>;
}

export type QuickCreate = (title: string, intent: BoardIntent) => Promise<unknown>;

export function QuickAddButton({ word = "ticket", name, label, open, onToggle }: { word?: BoardWord; name: string; label?: string; open: boolean; onToggle(): void }) {
  return <button type="button" className="lens-board-quick-add-btn" aria-label={`Add a ${word} to ${name}`}
    aria-expanded={open} title={`Add a ${word} to ${name}`} onClick={event => { event.stopPropagation(); onToggle(); }}>
    <Plus aria-hidden="true" size={14} />{label}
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
    <Input ref={input} aria-label={said(intent.scope, "New ticket title")} placeholder="Issue title" autoFocus readOnly={busy} value={title}
      onChange={event => setTitle(event.target.value)}
      onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }} />
    <small>Enter adds · Esc cancels</small>
    {error && <span role="alert">{error}</span>}
  </form>;
}
