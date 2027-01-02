import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { formatSupportDetails } from "@/lib/humanLabels";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { isImeComposing } from "@/ui/design/utils/composerKeys";
import { boardTags } from "./actionBoardListModel";
import { FileFollowUp } from "./FileFollowUp";
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { TicketProjectAudit } from "./TicketProjectAudit";
import { TicketPage } from "./TicketPage";
import { TicketHalves } from "./TicketHalves";
import { useDecoTicket } from "./useDecoTicket";
import { cn } from "@/lib/utils";
import {
  Archive,
  ArrowLeft,
  ArrowUpRight,
  CalendarDays,
  CheckCircle2,
  Link2,
  RotateCcw,
  Trash2,
} from "lucide-react";
import {
  Button,
  IconButton,
  Input,
  Select,
  Textarea,
} from "@/ui/design/primitives";
import {
  archiveActionItem,
  CommentPanelStateProvider,
  restoreActionItem,
  TicketCloseNoticeBanner,
  TicketClosePanel,
  useDocumentNoteMentions,
  useProjectCommentDelivery,
  useTicketCloseAction,
  type CommentSubjectInput,
  type ProjectMeta,
  type TicketUpdateFn,
  PersonChip,
  ProjectReferenceScope,
} from "@/ui/extensions/host";
import { useTicketOwnerDisplay } from "@/lib/ticketOwnerNamesCache";
import { useProjectPeople } from "./jira/jiraBoard";
import { isPersonAssignee } from "./actionBoardListModel";
import { isOpaqueAgentId } from "@/lib/humanLabels";
import { ActionBoardDiscussion, ActionBoardUpdates } from "./ActionBoardUpdates";
import { backendRefusalText, refreshActionBoardItems, useActionBoardTicketUpdater } from "./actionBoardStore";
import { ConfirmDialog, TabStrip } from "@/ui/design/patterns";
import type { ActionTrack } from "@/runtime/types/projects";
import {
  EXECUTION_LABEL,
  OWNER_LABEL,
  actionDisplayTitle,
  PRIORITY_LABEL,
  SOURCE_LABEL,
  formatActorDisplay,
  humanUiPartLabel,
  statusLabel,
  assigneeLabel,
  linkedTicketOwners,
  ticketOwnerDisplay,
  normalizeAssignee,
  normalizeStringArray,
  projectTracks,
  waitingOnLabel,
  type ActionStatus,
  type ActionItem,
  type DraftAction,
} from "./actionBoardModel";
import type { BoardIntent } from "./actionBoardColumns";
import type { DraftField } from "./actionBoardDraft";
import { revealBlock } from "./ActionBoardExpand";
import { ActionStatusChip, TicketTags, CopyAlias, Field, Pill, SelectField, StatusRing, statusTone } from "./ActionBoardShared";
import {
  CARD_SUBTASKS_SHOWN, SUBTASKS_SHOWN, TaskCriteria, TaskCut, TaskDescription, TaskMetaLine, TaskSubtasks,
  TaskTextField, TaskTitleField, type TaskOwnerControl,
} from "./ActionBoardTaskOpen";
import { ActionBoardAssociations, hasDraggedFilePath, LENS_FILE_PATH_MIME } from "./ActionBoardAssociations";
import { TicketStoryStrip } from "./TicketStoryStrip";
import { said, wordOf } from "@/lib/boardWord";

const DRAFT_FIELD_LABEL: Partial<Record<DraftField, string>> = {
  title: "Title",
  description: "Description",
  status: "Status",
  priority: "Priority",
  egregoreProjectId: egregoreChatEnabled ? "Egregore project" : "Project",
  trackId: "Track",
  assignee: "Assignee",
  metadata: "Waiting on",
  acceptance_criteria: "Acceptance criteria",
  dueDate: "Due date",
  repo: "Repo",
  branch: "Branch",
  owner: "Owner",
  executionMode: "Execution",
  source: "Source",
  project: "Project tag",
  labels: "Labels",
  linearKey: "Linear key",
  linearUrl: "Linear URL",
  scheduledStart: "Scheduled start",
  scheduledEnd: "Scheduled end",
  estimateMinutes: "Estimate minutes",
  repoUrl: "Repo URL",
  linkedFile: "Linked file",
  linkedSessionIds: "Linked sessions",
  linkedPullRequest: "Pull request URL",
  linkedIssue: "Issue URL",
  runId: "Run id",
  sessionId: "Session id",
  lastAgentStatus: "Last agent status",
  lastAgentError: "Last agent error",
};

function draftValueText(
  field: DraftField,
  value: unknown,
  context?: {
    item?: Pick<ActionItem, "egregoreProjectId">;
    ownerDisplay?: (id: string) => { name: string; title?: string; unknown?: boolean };
  },
): string {
  if (value === null || value === undefined || value === "") return "(empty)";
  if (field === "status" && typeof value === "string") {
    return statusLabel(value as ActionStatus, context?.item);
  }
  if (field === "priority" && typeof value === "string") {
    return (PRIORITY_LABEL as Record<string, string>)[value] ?? value;
  }
  if (field === "executionMode" && typeof value === "string") {
    return (EXECUTION_LABEL as Record<string, string>)[value] ?? value;
  }
  if (field === "owner" && typeof value === "string") {
    return (OWNER_LABEL as Record<string, string>)[value] ?? value;
  }
  if (field === "source" && typeof value === "string") {
    return (SOURCE_LABEL as Record<string, string>)[value] ?? value;
  }
  if (Array.isArray(value)) return value.length ? value.join(", ") : "(empty)";
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (field === "assignee" || typeof record.id === "string") {
      const rawId = typeof record.id === "string" ? record.id.trim() : "";
      if (!rawId) return "Unassigned";
      return context?.ownerDisplay ? formatActorDisplay(rawId, context.ownerDisplay as never).name : rawId;
    }
    const parts: string[] = [];
    if (typeof record.waiting_on === "string" && record.waiting_on.trim()) {
      const who = context?.ownerDisplay
        ? formatActorDisplay(record.waiting_on, context.ownerDisplay as never).name
        : record.waiting_on.trim();
      parts.push(`Waiting on ${who}`);
    }
    if (typeof record.ui_part === "string" && record.ui_part.trim()) {
      parts.push(`UI part: ${humanUiPartLabel(record.ui_part)}`);
    }
    if (parts.length) return parts.join(" · ");
    const keys = Object.keys(record).filter((k) => record[k] !== null && record[k] !== undefined && record[k] !== "");
    return keys.length ? `${keys.length} updated field${keys.length === 1 ? "" : "s"}` : "(empty)";
  }
  return String(value);
}

/**
 * The detail's delete flow. Where a deleted ticket can come back it always asks
 * (`confirm-hide`). Elsewhere a task with comment threads asks first.
 */
export type ActionDeleteState =
  | { phase: "idle"; error: string | null }
  | { phase: "busy"; taskId: string }
  | {
      phase: "confirm-threads";
      /** The task the user asked to delete, captured at the click. */
      taskId: string;
      /** The delete's intent (visit, scope, task): the confirmation sends only on it. */
      intent: BoardIntent;
      alias: string | null;
      count: number | null;
      busy: boolean;
      error: string | null;
    }
  | {
      phase: "confirm-hide";
      taskId: string;
      intent: BoardIntent;
      alias: string | null;
      /** How many comments go out of sight with it; null when that is not known. */
      comments: number | null;
      busy: boolean;
      error: string | null;
    };

function hiddenWith(comments: number | null): string {
  if (comments === 0) return "It leaves the board.";
  if (comments === null) return "It leaves the board, and its comments are hidden.";
  return `It leaves the board, and its ${comments === 1 ? "comment is" : `${comments} comments are`} hidden.`;
}

function threadCountText(count: number | null): string {
  if (count === null) return "comment threads";
  return count === 1 ? "1 comment thread" : `${count} comment threads`;
}

/** A row or card already supplies part of the detail header. */
export type ActionDetailPlacement = "companion" | "page" | "overview-row" | "list-row" | "card" | "nested";

const editTabs = ["Details", "Planning", "Links", "More"].map((label) => ({ id: label, label }));

export function ActionDetail({
  placement = "companion",
  initialThreadRef,
  threadOpenRequest,
  editing,
  pendingSave,
  changingStatus,
  stored,
  onEdit,
  onCancel,
  onStatusChange,
  onMoveToIdeas = null,
  conflicts = [],
  deleteState = { phase: "idle", error: null },
  dirty,
  draft,
  onCancelDelete,
  onChange,
  onClose,
  onConfirmDeleteThreads,
  onConfirmDelete,
  onDelete,
  onSave,
  onUseOtherVersion,
  projectNameById,
  projects,
  saveError = null,
  notice = null,
  selected,
  tracks = [],
  tracksUnavailable = false,
  depth = 0,
  path = [],
  subtasks = [],
  renderSubtask,
  onOpenOwn = null,
  onOpenTask,
  changingOwner = false,
  onAssign,
  onLifecycleUpdate,
  onPatch,
  onAddSubtask = null,
  pathProgress = null,
  headerActions = null,
  showBack = true,
  outsideBoard = false,
  sections,
}: {
  /** The controls at the end of the heading (the rail: Pop out; the pop-up: Dock, Link, Close). */
  headerActions?: ReactNode;
  /** The back arrow at the start of the heading (the rail has it; the pop-up closes from its own controls). */
  showBack?: boolean;
  /** Opened from outside Action Board (so chips inside stay in popup mode). */
  outsideBoard?: boolean;
  /**
   * The ticket's sections built elsewhere, in Operator's order: Description,
   * Subtasks, Documents, Related, Updates, Discussion. Documents,
   * Related and Updates are separate builds: each has its slot here, empty
   * until it exists.
   */
  sections?: { documents?: ReactNode; related?: ReactNode; updates?: ReactNode };
  /** Add a subtask to this ticket (the + in its Subtasks head); absent where it cannot be added. */
  onAddSubtask?: ((title: string, intent: BoardIntent) => Promise<void>) | null;
  /** The story's subtasks done out of total, shown at the end of the path. */
  pathProgress?: { done: number; total: number } | null;
  /** How many open cards this one is inside (0: it stands under its own row, card or heading). */
  depth?: number;
  /** The tickets above this one, root first. Shown only when it stands on its own with no row above it. */
  path?: readonly ActionItem[];
  /** This ticket's own subtasks, in the order shown. */
  subtasks?: readonly ActionItem[];
  /** A subtask opened in place: the same card, one level in. */
  renderSubtask?: (item: ActionItem) => ReactNode;
  /** Open a ticket in a tab of its own, when the workbench has task tabs. */
  onOpenOwn?: ((item: ActionItem) => void) | null;
  /** Open a ticket of the path (a tab of its own, else this detail moves to it). */
  onOpenTask?: (item: ActionItem) => void;
  changingOwner?: boolean;
  /** Give the task to a linked agent ("" for nobody). Absent: the owner is read-only. */
  onAssign?: (id: string) => void;
  /** Operator close/reopen write adapter bound to the board's intent/store. */
  onLifecycleUpdate?: TicketUpdateFn;
  /** Changes single fields of the ticket where they stand. Refused, it rejects with why. Absent: only the form changes them. */
  onPatch?: (patch: Partial<DraftAction>) => Promise<void>;
  placement?: ActionDetailPlacement;
  initialThreadRef?: string;
  threadOpenRequest?: string;
  editing: boolean;
  pendingSave: boolean;
  changingStatus: boolean;
  stored: DraftAction;
  onEdit: () => void;
  onCancel: () => void;
  /** A pick from the status menu, with the intent taken when that menu opened. */
  onStatusChange: (status: ActionStatus, opened: BoardIntent) => void;
  /**
   * Move to Ideas from the ticket's own status menu (the row and card menus'
   * action). `unsentReply` reads, at the moment it is called, whether this
   * card's Discussion or Updates composer holds text not yet sent. Absent:
   * not offered.
   */
  onMoveToIdeas?: ((opened: BoardIntent, unsentReply: () => boolean) => void) | null;
  /** User-owned fields another writer changed, with that writer's value. */
  conflicts?: ReadonlyArray<{ field: DraftField; otherValue: unknown }>;
  deleteState?: ActionDeleteState;
  dirty: boolean;
  draft: DraftAction;
  onCancelDelete?: () => void;
  onChange: (patch: Partial<DraftAction>) => void;
  onClose: () => void;
  onConfirmDeleteThreads?: () => void;
  onConfirmDelete?: () => void;
  onDelete: () => void;
  onSave: () => void;
  onUseOtherVersion?: (field: DraftField) => void;
  projectNameById: Map<string, string>;
  projects: readonly ProjectMeta[];
  /** The backend's refusal of the last save, already worded. */
  saveError?: string | null;
  /** A quiet outcome to show on the ticket (Move to Ideas landed). */
  notice?: string | null;
  selected: ActionItem | null;
  /** Every project's tracks; the field offers the draft's project's only. */
  tracks?: readonly ActionTrack[];
  /** No runtime: tracks cannot be read or set here. */
  tracksUnavailable?: boolean;
}) {
  const inline = placement !== "companion";
  const showHeading = placement === "companion" || placement === "page";
  // Edit makes the card's own text editable where it stands (Operator
  // context); the full form, with the rarely used fields, is one click
  // further ("More fields").
  const [fullForm, setFullForm] = useState(false);
  if (!editing && fullForm) setFullForm(false);
  // Escape with unsaved text asks first: "Discard" or "Keep editing".
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  if (!editing && confirmDiscard) setConfirmDiscard(false);
  const form = editing && fullForm;
  const inPlace = editing && !fullForm;
  const escape = () => (dirty ? setConfirmDiscard(true) : onCancel());
  // Read: the meta line carries the status and Edit. Form: this header names the form's status.
  const showHeader = showHeading || (form && placement !== "card");
  const [tab, setTab] = useState("Details");
  const [fileDropActive, setFileDropActive] = useState(false);
  // A reply or an update not sent belongs to work in hand: Move to Ideas asks
  // here (live) first.
  const discussionRef = useRef<HTMLDivElement>(null);
  const unsentReply = () =>
    Array.from(discussionRef.current?.querySelectorAll("textarea") ?? []).some((field) => field.value.trim() !== "") ||
    Array.from(detailRef.current?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(".lens-upd-composer input, .lens-upd-composer textarea") ?? []).some(
      (field) => field.value.trim() !== "",
    );
  const [fileDropRequest, setFileDropRequest] = useState<{ path: string; nonce: number } | null>(null);
  const detailRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const detail = detailRef.current;
    if (!inline || !form || !detail) return;
    detail.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    revealBlock(detail, detail, false);
  }, [inline, form]);

  // Where this task's comments can be sent: its STORED project's linked
  // agents; the stored assignee preselects one only by its exact agent id.
  const commentDelivery = useProjectCommentDelivery({
    projectId: selected?.egregoreProjectId || null,
    assigneeId: selected?.assignee.id ?? null,
  });
  const projectPeople = useProjectPeople(selected?.egregoreProjectId || null);
  const storedTicket = selected
    ? {
        ...selected,
        ...stored,
        id: selected.id,
        createdAt: selected.createdAt,
        updatedAt: selected.updatedAt,
        completedAt: selected.completedAt,
      }
    : null;
  const defaultLifecycleUpdate = useActionBoardTicketUpdater();
  const closeAction = useTicketCloseAction({
    ticket: storedTicket,
    delivery: commentDelivery,
    performUpdate: onLifecycleUpdate ?? defaultLifecycleUpdate,
  });
  const [closePanelOpen, setClosePanelOpen] = useState(false);
  const [closeOutcome, setCloseOutcome] = useState<"done" | "abandoned">("done");
  const closeTriggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setClosePanelOpen(false);
  }, [selected?.id, closeAction.closed, editing]);
  const [auditId, setAuditId] = useState<string>();
  const [archiveReasonInput, setArchiveReasonInput] = useState("");
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState("");
  const resolveCachedOwner = useTicketOwnerDisplay();
  const themeProps = useThemeScopeProps();
  const deco = useDecoTicket();
  const mentionControl = useDocumentNoteMentions(stored?.egregoreProjectId || null).control;
  if (!selected) {
    return null;
  }
  // The owner changes in place where the board can name who to give it to: You, the project's people, and linked agents.
  const owners = linkedTicketOwners(commentDelivery?.targets ?? []);
  const peopleChoices = projectPeople.people.map((person) => ({
    id: person.personId,
    label: person.name,
    kind: "person" as const,
    jiraLinked: person.jiraLinked,
    ...(person.jiraAvatarUrl ? { avatarUrl: person.jiraAvatarUrl } : {}),
  }));
  const combinedOwners = [...peopleChoices, ...owners];
  const primaryOwnerDisplay = ticketOwnerDisplay(combinedOwners, stored.assignee.id);
  const ownerDisplay = primaryOwnerDisplay.unknown
    ? resolveCachedOwner(stored.egregoreProjectId, stored.assignee.id)
    : primaryOwnerDisplay;
  const ownerName = isPersonAssignee(stored.assignee.id)
    ? "You"
    : stored.assignee.type === "profile" ||
        combinedOwners.some((owner) => owner.id === stored.assignee.id) ||
        !ownerDisplay.unknown ||
        isOpaqueAgentId(stored.assignee.id)
      ? ownerDisplay.name
      : assigneeLabel(stored.assignee);
  // An owned task can always be given to nobody, and You / project people / agents are offered when editable.
  const ownerControl: TaskOwnerControl | null = onAssign
    ? {
        candidates: owners,
        you: { id: "you", label: "You", jiraLinked: projectPeople.you.jiraLinked },
        people: peopleChoices,
        jiraConnected: projectPeople.jiraConnected,
        busy: changingOwner,
        assign: onAssign,
      }
    : null;
  const waitingOn = waitingOnLabel(draft);
  const alias = selected.ref ?? null;
  const trackOptions = draft.egregoreProjectId
    ? projectTracks(tracks, draft.egregoreProjectId).filter(
        (track) => track.state === "active" || track.id === draft.trackId,
      )
    : [];
  const storedProject = projectNameById.get(stored.egregoreProjectId)
    || (stored.project !== stored.egregoreProjectId ? stored.project : "");
  const storedTrack = tracks.find(track => track.id === stored.trackId && track.project_id === stored.egregoreProjectId);
  const trackKnown = !draft.trackId || trackOptions.some((track) => track.id === draft.trackId);
  // The stored task, not the unsaved draft, is what the threads are about.
  const commentSubject: CommentSubjectInput = {
    kind: "task",
    taskId: selected.id,
    alias: selected.ref ?? null,
    title: actionDisplayTitle(stored),
  };

  const handleCardDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFilePath(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "link";
    setFileDropActive(true);
  };

  const handleCardDragLeave = (event: DragEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setFileDropActive(false);
    }
  };

  const handleCardDrop = (event: DragEvent<HTMLElement>) => {
    setFileDropActive(false);
    if (!hasDraggedFilePath(event.dataTransfer)) return;
    event.preventDefault();
    const droppedPath = event.dataTransfer.getData(LENS_FILE_PATH_MIME).trim();
    if (droppedPath) {
      setFileDropRequest((prev) => ({ path: droppedPath, nonce: (prev?.nonce ?? 0) + 1 }));
    }
  };

  const ticketPage = placement === "companion" || placement === "page";
  const halves = ticketPage && deco;
  const archiving = async (work: () => Promise<void>) => {
    setArchiveBusy(true);
    setArchiveError("");
    try {
      await work();
      return true;
    } catch (err) {
      setArchiveError(backendRefusalText(err));
      return false;
    } finally {
      setArchiveBusy(false);
    }
  };
  const archive = (reason: string) => archiving(async () => {
    await archiveActionItem({ id: selected.id, reason, actor: "user", expected_project_id: stored.egregoreProjectId || "" });
    await refreshActionBoardItems();
    onClose?.();
  });
  const restore = () => void archiving(async () => {
    await restoreActionItem({ id: selected.id, actor: "user", note: "Restored from ticket detail" });
    await refreshActionBoardItems();
  });
  const lifecycle = closeAction.available && !editing ? {
    closed: closeAction.closed,
    run: () => {
      if (closeAction.closed) {
        void closeAction.reopenTicket();
      } else {
        closeAction.clearFeedback();
        setCloseOutcome("done");
        setClosePanelOpen(open => !open);
      }
    },
  } : undefined;
  const story = (
  <div className="lens-task-col-text">
    {inPlace ? (
      <TaskTextField label="Description" placeholder="Add a description" value={draft.description}
        control={mentionControl} onChange={(description) => onChange({ description })} onSave={onSave} onCancel={escape} />
    ) : stored.description.trim() ? (
      <TaskCut cut={placement === "card" || placement === "nested"}>
        <TaskDescription text={stored.description} />
      </TaskCut>
    ) : ticketPage ? <small>No story recorded</small> : null}
    {inPlace && stored.acceptance_criteria.trim() ? (
      <TaskTextField label="Acceptance criteria" placeholder={said(stored.egregoreProjectId, "What must be true for this ticket to be done...")}
        value={draft.acceptance_criteria} control={mentionControl} onChange={(acceptance_criteria) => onChange({ acceptance_criteria })}
        onSave={onSave} onCancel={escape} />
    ) : inPlace ? null : ticketPage && !stored.acceptance_criteria.trim() ? (
      <div><h4>Turn over when</h4><small>No acceptance criteria recorded</small></div>
    ) : (
      <TaskCriteria label={ticketPage ? "Turn over when" : undefined} text={stored.acceptance_criteria} />
    )}
    {inPlace ? (
      // Right under the edited text and held at the bottom of the view while the text is
      // taller than it: Save and Cancel are always in reach.
      <div className="lens-task-edit-bar">
        {confirmDiscard ? (
          <span className="lens-task-edit-actions" role="group" aria-label="Discard changes">
            <span className="lens-task-edit-ask">Discard your changes?</span>
            <Button size="xs" variant="destructive" onClick={onCancel}>Discard</Button>
            <Button size="xs" variant="ghost" autoFocus onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
          </span>
        ) : (
          <span className="lens-task-edit-actions" role="group" aria-label="Edit in place">
            {/* The rarely used fields: a quiet link at the start; Cancel and Save at the end, as buttons. */}
            <Button size="xs" variant="link" className="lens-task-more-fields" onClick={() => setFullForm(true)}>More fields</Button>
            {dirty ? <Pill tone="amber">Unsaved</Pill> : null}
            <span className="lens-task-edit-pair">
              <Button size="sm" variant="outline" className="lens-task-cancel" disabled={pendingSave} onClick={onCancel}>Cancel</Button>
              <Button size="sm" variant="primary" className="lens-task-save" disabled={!dirty} onClick={onSave}>Save</Button>
            </span>
          </span>
        )}
      </div>
    ) : null}
  </div>
  );
  const auditing = ticketPage && !editing && auditId === selected.id && !!stored.egregoreProjectId;
  const manager = commentDelivery?.targets.find(t => t.linkId === commentDelivery.projectManagerLinkId)?.label;
  /** What a person has to know about the ticket's texts and changes. */
  const notes = <>
    {saveError ? (
      <p className="lens-board-detail-error" role="alert">
        {saveError}
      </p>
    ) : null}
    {notice ? (
      <p className="lens-board-detail-notice" role="status">
        {notice}
      </p>
    ) : null}
    {editing && conflicts.length ? (
      <section
        className="lens-board-detail-section u-stack u-gap-2"
        role="status"
        aria-label="Changed elsewhere"
      >
        {conflicts.map(({ field, otherValue }) => {
          const label = DRAFT_FIELD_LABEL[field] ?? field;
          return (
            <div key={field} className="u-row u-gap-2">
              <Pill tone="amber">Changed elsewhere</Pill>
              <span className="u-min-w-0 u-flex-1">
                {label} is now "{draftValueText(field, otherValue, {
                  item: selected,
                  ownerDisplay: (id) => ticketOwnerDisplay(owners, id),
                })}". Your text is kept;
                {" "}{halves ? "Done" : "Save"} replaces it.
              </span>
              {onUseOtherVersion ? (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Use other version of ${label}`}
                  onClick={() => onUseOtherVersion(field)}
                >
                  Use other version
                </Button>
              ) : null}
            </div>
          );
        })}
      </section>
    ) : null}
  </>;
  const closingNotes = <>
    {closePanelOpen && !closeAction.closed ? (
      <TicketClosePanel
        word={wordOf(stored.egregoreProjectId)}
        ticketLabel={selected.ref ? `${selected.ref} · ${actionDisplayTitle(stored)}` : actionDisplayTitle(stored)}
        owner={closeAction.owner}
        busy={closeAction.busy}
        error={closeAction.error}
        doneBlocked={closeAction.doneBlocked}
        initialOutcome={closeOutcome}
        onSubmit={async (outcome, note) => {
          const result = await closeAction.closeTicket(outcome, note);
          if (result.ok) setClosePanelOpen(false);
        }}
        onCancel={() => {
          closeAction.clearFeedback();
          setClosePanelOpen(false);
          closeTriggerRef.current?.focus({ preventScroll: true });
        }}
      />
    ) : null}
    {!closePanelOpen && closeAction.error ? (
      <p className="lens-board-detail-error" role="alert">
        {closeAction.error}
      </p>
    ) : null}
    <TicketCloseNoticeBanner
      notice={closeAction.notice}
      retrying={closeAction.retryingNotify}
      onRetry={closeAction.retryNotify}
      onDismiss={closeAction.clearFeedback}
    />
  </>;
  const dialogs = <>
    <ConfirmDialog
      open={deleteState.phase === "confirm-threads"}
      title={said(stored.egregoreProjectId, "Delete this ticket and its comment threads?")}
      description={
        deleteState.phase === "confirm-threads"
          ? `${deleteState.alias ?? said(stored.egregoreProjectId, "This ticket")} has ${threadCountText(deleteState.count)}. Deleting the ${wordOf(stored.egregoreProjectId)} deletes ${
              deleteState.count === 1 ? "it" : "them"
            } and every comment in ${deleteState.count === 1 ? "it" : "them"}. This cannot be undone.`
          : undefined
      }
      confirmLabel={`Delete ${wordOf(stored.egregoreProjectId)} and ${threadCountText(deleteState.phase === "confirm-threads" ? deleteState.count : null)}`}
      destructive
      busy={deleteState.phase === "confirm-threads" && deleteState.busy}
      error={deleteState.phase === "confirm-threads" ? deleteState.error : null}
      onCancel={() => onCancelDelete?.()}
      onConfirm={() => onConfirmDeleteThreads?.()}
    />
    <ConfirmDialog
      open={deleteState.phase === "confirm-hide"}
      title={`Delete ${deleteState.phase === "confirm-hide" && deleteState.alias ? deleteState.alias : "this ticket"}?`}
      description={deleteState.phase === "confirm-hide" ? hiddenWith(deleteState.comments) : undefined}
      confirmLabel="Delete"
      destructive
      busy={deleteState.phase === "confirm-hide" && deleteState.busy}
      error={deleteState.phase === "confirm-hide" ? deleteState.error : null}
      onCancel={() => onCancelDelete?.()}
      onConfirm={() => onConfirmDelete?.()}
    />
  </>;
  const page = <TicketHalves
    item={{ ...selected, ...stored, id: selected.id, createdAt: selected.createdAt, updatedAt: selected.updatedAt }}
    path={depth === 0 ? path : []} pathProgress={pathProgress} subtasks={subtasks}
    owner={{ name: ownerName, control: ownerControl, assign: onAssign }}
    manager={manager} project={storedProject} projects={projects} tracks={tracks} track={storedTrack?.name}
    busy={changingStatus || pendingSave || closeAction.busy}
    edit={{
      active: editing, blocked: changingStatus || closeAction.busy, draft, dirty, saving: pendingSave,
      start: onEdit, save: dirty ? onSave : onCancel, change: onChange,
      escape, asking: confirmDiscard, discard: onCancel, goOn: () => setConfirmDiscard(false),
    }}
    onStatus={onStatusChange}
    onMoveToIdeas={onMoveToIdeas ? (opened) => onMoveToIdeas(opened, unsentReply) : null}
    closing={closeAction.available && !editing ? {
      closed: closeAction.closed, busy: closeAction.busy, reopen: () => void closeAction.reopenTicket(),
      close: (outcome) => {
        closeAction.clearFeedback();
        setCloseOutcome(outcome);
        setClosePanelOpen(true);
      },
    } : null}
    onPatch={onPatch}
    onAddSubtask={onAddSubtask} onOpenTask={onOpenTask} onOpenOwn={onOpenOwn}
    onAudit={stored.egregoreProjectId ? () => setAuditId(selected.id) : null}
    onDelete={deleteState.phase === "idle" && !pendingSave ? onDelete : null}
    archive={{ busy: archiveBusy, error: archiveError, run: archive, restore }}
    comments={{ subject: commentSubject, delivery: commentDelivery, initialThreadRef, threadOpenRequest }}
    dropped={fileDropRequest}
    notes={<>
      {notes}
      {deleteState.phase === "idle" && deleteState.error ? <p className="lens-board-detail-error" role="alert">{deleteState.error}</p> : null}
      {closingNotes}
    </>}
    bar={{ ...(showBack ? { back: onClose } : {}), actions: headerActions }}
    extensions={<>{sections?.documents}{sections?.related}{sections?.updates}</>}
  />;
  const detail = (
    <aside
      {...themeProps}
      ref={detailRef}
      className={cn("lens-board-detail-aside lens-task-open", inline ? "lens-board-detail-inline" : "lens-board-detail-companion")}
      data-placement={placement}
      data-ticket-detail={(ticketPage && !halves) || undefined}
      data-depth={depth}
      data-editing={editing ? (form ? "form" : "inline") : undefined}
      data-file-drop={fileDropActive ? "true" : undefined}
      onDragOver={handleCardDragOver}
      onDragLeave={handleCardDragLeave}
      onDrop={handleCardDrop}
    >
      {auditing && <TicketProjectAudit item={selected} project={storedProject || "Project"}
        manager={manager} onBack={() => setAuditId(undefined)} />}
      {halves ? <div className="ticket-halves-host" ref={discussionRef} hidden={auditing}>{page}{dialogs}</div> :
      <div className="u-stack u-min-h-0" hidden={auditing}>
        <div className="lens-board-detail-header" hidden={!showHeader}>
          {/* A task on its own: its story is the first line, above its title (the mock-up, screen 10). */}
          {depth === 0 && showHeading && !form && path.length ? (
            <TicketStoryStrip ticketId={selected.id} path={path} progress={pathProgress} outsideBoard={outsideBoard} onOpen={(item) => onOpenTask?.(item)} />
          ) : null}
          <div className="lens-board-detail-header-row u-row" data-inline-controls={!showHeading || undefined}>
            {showHeading && showBack && (
              <IconButton
                type="button"
                className="lens-board-detail-back-btn"
                aria-label="Close action detail"
                title="Close action detail"
                variant="ghost"
                size="icon"
                onClick={onClose}
              >
                <ArrowLeft className="lens-board-rail-heading-glyph" />
              </IconButton>
            )}
            {showHeading && <span className="ticket-identity">
              <StatusRing status={stored.status} scope={stored.egregoreProjectId} />
              {alias && <CopyAlias alias={alias} what="task" className="ticket-id" />}
            </span>}
            {showHeading && !form && <ActionStatusChip lifecycle={lifecycle} status={stored.status} scope={stored.egregoreProjectId}
              target={selected.id} disabled={changingStatus || pendingSave || closeAction.busy}
              onChange={onStatusChange} onMoveToIdeas={onMoveToIdeas ? opened => onMoveToIdeas(opened, unsentReply) : null} />}
            {showHeading && !inPlace && (
              <h2 className="lens-board-detail-title u-min-w-0 u-flex-1">
                {actionDisplayTitle(stored)}
              </h2>
            )}
            {showHeading && inPlace ? (
              <span className="lens-board-detail-title-edit u-min-w-0">
                <TaskTitleField value={draft.title} onChange={(title) => onChange({ title })} onSave={onSave} onCancel={escape} autoFocus />
              </span>
            ) : null}
            {placement !== "card" && form && <Pill tone={statusTone(draft.status, draft.egregoreProjectId)}>{statusLabel(draft.status, draft)}</Pill>}
            {form && showHeader && dirty && <Pill tone="amber">Unsaved</Pill>}
            {showHeading && headerActions ? <span className="lens-board-detail-head-actions u-row">{headerActions}</span> : null}
          </div>
        </div>
        <div className="lens-board-detail-body u-flex-1 u-min-h-0 u-stack u-gap-4">
          {notes}
          {form ? (
            <>
              <TabStrip className="lens-board-detail-tabs" ariaLabel={said(stored.egregoreProjectId, "Edit ticket")} activeId={tab} items={editTabs} onSelect={setTab} />
              <section
                className="lens-board-detail-section"
                role="tabpanel"
                aria-label={tab}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && !pendingSave && !event.defaultPrevented && !isImeComposing(event)) {
                    event.preventDefault();
                    event.stopPropagation();
                    escape();
                  }
                }}
              >
                {tab === "Details" && (
                  <div className="u-stack u-gap-3">
                    <Field label="Title">
                      <Input
                        placeholder="Title"
                        value={draft.title}
                        onChange={(event) => onChange({ title: event.target.value })}
                      />
                    </Field>
                    <Field label="Description">
                      <Textarea
                        className="lens-board-textarea"
                        placeholder="Add detailed description..."
                        value={draft.description}
                        onChange={(event) =>
                          onChange({ description: event.target.value })
                        }
                      />
                    </Field>
                    <Field label="Acceptance criteria">
                      <Textarea
                        className="lens-board-textarea"
                        placeholder={said(stored.egregoreProjectId, "What must be true for this ticket to be done...")}
                        value={draft.acceptance_criteria}
                        onChange={(event) =>
                          onChange({ acceptance_criteria: event.target.value })
                        }
                      />
                    </Field>
                  </div>
                )}
                {tab === "Planning" && (
                  <div className="u-stack u-gap-3">
                    <SelectField
                      label="Priority"
                      value={draft.priority}
                      onChange={(priority) => onChange({ priority })}
                      options={PRIORITY_LABEL}
                    />
                    <div className="lens-board-detail-field-pair u-gap-3">
                      <SelectField
                        label="Owner"
                        value={draft.owner}
                        onChange={(owner) => onChange({ owner })}
                        options={OWNER_LABEL}
                      />
                      <SelectField
                        label="Execution"
                        value={draft.executionMode}
                        onChange={(executionMode) => onChange({ executionMode })}
                        options={EXECUTION_LABEL}
                      />
                    </div>
                    <Field label={egregoreChatEnabled ? "Egregore project" : "Project"}>
                      <Select
                        className="lens-board-control"
                        value={draft.egregoreProjectId}
                        onChange={(event) => {
                          const egregoreProjectId = event.target.value;
                          onChange({
                            egregoreProjectId,
                            project: egregoreProjectId
                              ? (projectNameById.get(egregoreProjectId) ??
                                draft.project)
                              : draft.project,
                            // A track belongs to one project: moving the task clears
                            // it, as the backend does.
                            trackId:
                              egregoreProjectId === draft.egregoreProjectId
                                ? (draft.trackId ?? null)
                                : null,
                          });
                        }}
                      >
                        <option value="">{egregoreChatEnabled ? "No linked Egregore project" : "No linked project"}</option>
                        {projects.map((project) => (
                          <option key={project.id} value={project.id}>
                            {project.name}
                          </option>
                        ))}
                      </Select>
                    </Field>
                    <Field label="Track">
                      <Select
                        className="lens-board-control"
                        value={draft.trackId ?? ""}
                        disabled={!draft.egregoreProjectId}
                        onChange={(event) => onChange({ trackId: event.target.value || null })}
                      >
                        {draft.egregoreProjectId ? (
                          <>
                            <option value="">No track</option>
                            {trackOptions.map((track) => (
                              <option key={track.id} value={track.id}>
                                {track.state === "archived" ? `${track.name} (archived)` : track.name}
                              </option>
                            ))}
                            {trackKnown ? null : (
                              <option value={draft.trackId ?? ""}>Unknown track</option>
                            )}
                          </>
                        ) : (
                          <option value="">No track (pick a project first)</option>
                        )}
                      </Select>
                      {tracksUnavailable ? (
                        <span className="lens-board-detail-error">Tracks are not available in this window.</span>
                      ) : null}
                    </Field>
                    <Field label="Assignee">
                      <Input
                        placeholder="Unassigned"
                        value={assigneeLabel(draft.assignee)}
                        onChange={(event) =>
                          onChange({ assignee: normalizeAssignee(event.target.value) })
                        }
                      />
                    </Field>
                    <Field label="Waiting on">
                      <Input
                        placeholder="Person or agent waiting on"
                        value={waitingOn}
                        onChange={(event) =>
                          onChange({
                            metadata: {
                              ...draft.metadata,
                              waiting_on: event.target.value,
                            },
                          })
                        }
                      />
                    </Field>
                    <Field label="Due date">
                      <div className="lens-board-detail-date-wrap">
                        <CalendarDays className="lens-board-detail-date-icon" />
                        <Input
                          className="lens-board-detail-input-pl8"
                          type="date"
                          value={draft.dueDate}
                          onChange={(event) =>
                            onChange({ dueDate: event.target.value })
                          }
                        />
                      </div>
                    </Field>
                    <div className="lens-board-detail-field-pair u-gap-3">
                      <Field label="Scheduled start">
                        <Input
                          type="datetime-local"
                          value={draft.scheduledStart}
                          onChange={(event) =>
                            onChange({ scheduledStart: event.target.value })
                          }
                        />
                      </Field>
                      <Field label="Scheduled end">
                        <Input
                          type="datetime-local"
                          value={draft.scheduledEnd}
                          onChange={(event) =>
                            onChange({ scheduledEnd: event.target.value })
                          }
                        />
                      </Field>
                    </div>
                    <Field label="Estimate minutes">
                      <Input
                        inputMode="numeric"
                        value={draft.estimateMinutes ?? ""}
                        onChange={(event) =>
                          onChange({
                            estimateMinutes: event.target.value
                              ? Number(event.target.value)
                              : null,
                          })
                        }
                      />
                    </Field>
                    <SelectField
                      label="Source"
                      value={draft.source}
                      onChange={(source) => onChange({ source })}
                      options={SOURCE_LABEL}
                    />
                    <Field label="Project tag">
                      <Input
                        value={draft.project}
                        onChange={(event) =>
                          onChange({ project: event.target.value })
                        }
                      />
                    </Field>
                    <Field label="Labels">
                      <Input
                        placeholder="agent, review, release"
                        value={draft.labels.join(", ")}
                        onChange={(event) =>
                          onChange({
                            labels: normalizeStringArray(event.target.value),
                          })
                        }
                      />
                    </Field>
                  </div>
                )}
                {tab === "Links" && (
                  <div className="u-stack u-gap-3">
                    <div className="lens-board-detail-field-pair u-gap-3">
                      <Field label="Repo">
                        <Input
                          placeholder="Repository"
                          value={draft.repo}
                          onChange={(event) => onChange({ repo: event.target.value })}
                        />
                      </Field>
                      <Field label="Branch">
                        <Input
                          placeholder="Branch"
                          value={draft.branch}
                          onChange={(event) => onChange({ branch: event.target.value })}
                        />
                      </Field>
                    </div>
                    <Field label="Repo URL">
                      <Input
                        value={draft.repoUrl}
                        onChange={(event) =>
                          onChange({ repoUrl: event.target.value })
                        }
                      />
                    </Field>
                    <Field label="Linked file">
                      <Input
                        value={draft.linkedFile}
                        onChange={(event) =>
                          onChange({ linkedFile: event.target.value })
                        }
                      />
                    </Field>
                    <Field label="Linked sessions">
                      <Input
                        placeholder="Linked chat names or IDs"
                        value={draft.linkedSessionIds.join(", ")}
                        onChange={(event) =>
                          onChange({
                            linkedSessionIds: normalizeStringArray(
                              event.target.value,
                            ),
                          })
                        }
                      />
                    </Field>
                    <Field label="Pull request URL">
                      <Input
                        value={draft.linkedPullRequest}
                        onChange={(event) =>
                          onChange({ linkedPullRequest: event.target.value })
                        }
                      />
                    </Field>
                    <Field label="Issue URL">
                      <Input
                        value={draft.linkedIssue}
                        onChange={(event) =>
                          onChange({ linkedIssue: event.target.value })
                        }
                      />
                    </Field>
                    {draft.source === "linear" ? (
                      <div className="lens-board-detail-subcard">
                        <div className="lens-board-detail-subcard-header">
                          <Link2 className="lens-board-detail-context-glyph" />
                          Linear link
                        </div>
                        <Field label="Linear key">
                          <Input
                            placeholder="ENG-123"
                            value={draft.linearKey}
                            onChange={(event) =>
                              onChange({ linearKey: event.target.value })
                            }
                          />
                        </Field>
                        <Field label="Linear URL">
                          <Input
                            placeholder="https://linear.app/..."
                            value={draft.linearUrl}
                            onChange={(event) =>
                              onChange({ linearUrl: event.target.value })
                            }
                          />
                        </Field>
                      </div>
                    ) : null}
                    {(draft.runId || draft.sessionId || draft.lastAgentStatus || draft.lastAgentError) ? (
                      <details className="lens-board-detail-subcard">
                        <summary className="lens-board-detail-subcard-title">Diagnostics</summary>
                        <dl className="u-stack u-gap-2">
                          {draft.lastAgentStatus ? <div><dt>Last agent status</dt><dd>{draft.lastAgentStatus}</dd></div> : null}
                          {draft.lastAgentError ? <div><dt>Last agent error</dt><dd>{draft.lastAgentError}</dd></div> : null}
                          {(draft.runId || draft.sessionId) ? (
                            <div>
                              <dt>Support details</dt>
                              <dd>
                                <button
                                  type="button"
                                  className="lens-button lens-button-ghost lens-button-sm"
                                  onClick={() => {
                                    const details = formatSupportDetails([
                                      ["Run ID", draft.runId],
                                      ["Session ID", draft.sessionId],
                                    ]);
                                    if (details) void navigator.clipboard?.writeText?.(details);
                                  }}
                                >
                                  Copy details
                                </button>
                              </dd>
                            </div>
                          ) : null}
                        </dl>
                      </details>
                    ) : null}
                  </div>
                )}
                {tab === "More" && (
                  <div className="u-stack u-gap-3">
                    {!stored.archivedAt && (
                      <div className="u-stack u-gap-2" style={{ paddingBottom: 10, borderBottom: "1px solid var(--lens-border-subtle, rgba(128,128,128,0.2))" }}>
                        <label style={{ fontSize: 12, fontWeight: 500 }}>
                          Archive ticket (keeps full history, hides from active columns)
                          <Input
                            placeholder="Reason (e.g. duplicate or superseded)"
                            value={archiveReasonInput}
                            onChange={(e) => setArchiveReasonInput(e.target.value)}
                          />
                        </label>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={archiveBusy || !archiveReasonInput.trim()}
                          onClick={async () => { if (await archive(archiveReasonInput.trim())) setArchiveReasonInput(""); }}
                        >
                          <Archive className="lens-board-rail-heading-glyph" />
                          {archiveBusy ? "Archiving…" : said(stored.egregoreProjectId, "Archive ticket")}
                        </Button>
                        {archiveError ? <p className="lens-board-detail-error" role="alert">{archiveError}</p> : null}
                      </div>
                    )}
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={deleteState.phase !== "idle" || pendingSave}
                      onClick={onDelete}
                    >
                      <Trash2 className="lens-board-rail-heading-glyph" />
                      Delete
                    </Button>
                    {deleteState.phase === "idle" && deleteState.error ? (
                      <p className="lens-board-detail-error" role="alert">
                        {deleteState.error}
                      </p>
                    ) : null}
                  </div>
                )}
              </section>
            </>
          ) : null}
          {/* The read card stays mounted under the full form, so a reply being written is kept. */}
          <div className="lens-task-read" hidden={form}>
              {stored.archivedAt ? (
                <div
                  role="status"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    padding: "8px 12px",
                    marginBottom: 10,
                    borderRadius: 6,
                    border: "1px solid var(--lens-border-subtle, rgba(128,128,128,0.3))",
                    fontSize: 12,
                  }}
                >
                  <span>
                    <strong>Archived</strong>
                    {stored.canonicalItemRef ? ` · Canonical: ${stored.canonicalItemRef}` : ""}
                    {stored.archiveReason ? ` — ${stored.archiveReason}` : ""}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={archiveBusy}
                    onClick={restore}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    {archiveBusy ? "Restoring…" : "Restore"}
                  </Button>
                </div>
              ) : null}
              {inPlace && !showHeading ? (
                <TaskTitleField value={draft.title} onChange={(title) => onChange({ title })} onSave={onSave} onCancel={escape} autoFocus />
              ) : null}
              <TaskMetaLine
                item={{ ...selected, ...stored, id: selected.id, createdAt: selected.createdAt, updatedAt: selected.updatedAt }}
                status={stored.status}
                busy={changingStatus || pendingSave || closeAction.busy}
                metadata={ticketPage ? <>
                  <span className="ticket-byline">
                    {ownerName && (ownerDisplay.unknown ? <span title={ownerDisplay.title}>{ownerName}</span> :
                      <PersonChip name={ownerName} projectId={stored.egregoreProjectId || null} />)}
                    {storedProject ? <span title={`Project: ${storedProject}`}>{storedProject}</span> : null}
                    {storedTrack && <span>{storedProject ? "/ " : ""}{storedTrack.name}</span>}
                    {boardTags(selected).length > 0 && <TicketTags item={selected} />}
                  </span>
                  {stored.egregoreProjectId && !editing && <button type="button" className="ticket-audit-link"
                    onClick={() => setAuditId(selected.id)}>Project audit <ArrowUpRight size={15} /></button>}
                </> : undefined}
                editBusy={changingStatus || closeAction.busy}
                showStatus={!ticketPage && placement !== "card"}
                dirty={dirty && !form && !inPlace}
                owner={ownerControl}
                onStatusChange={onStatusChange}
                onMoveToIdeas={onMoveToIdeas ? (opened) => onMoveToIdeas(opened, unsentReply) : null}
                onOpenOwn={depth > 0 && onOpenOwn && selected.ref ? () => onOpenOwn(selected) : null}
                onEdit={() => {
                  setTab("Details");
                  onEdit();
                }}
                lifecycle={lifecycle}
                lifecycleAction={
                  lifecycle ? (
                    closeAction.closed ? (
                      <button
                        type="button"
                        className="lens-task-chip lens-task-chip-action"
                        aria-label={said(stored.egregoreProjectId, "Reopen ticket")}
                        title={said(stored.egregoreProjectId, "Reopen ticket")}
                        disabled={changingStatus || pendingSave || closeAction.busy}
                        onClick={lifecycle.run}
                      >
                        <RotateCcw aria-hidden="true" className="lens-project-action-glyph" />
                        <span>{closeAction.busy ? "Reopening…" : "Reopen"}</span>
                      </button>
                    ) : (
                      <button
                        ref={closeTriggerRef}
                        type="button"
                        className="lens-task-chip lens-task-chip-action"
                        aria-label={said(stored.egregoreProjectId, "Close ticket")}
                        title={said(stored.egregoreProjectId, "Close or abandon ticket")}
                        aria-expanded={closePanelOpen}
                        disabled={changingStatus || pendingSave || closeAction.busy}
                        onClick={lifecycle.run}
                      >
                        <CheckCircle2 aria-hidden="true" className="lens-project-action-glyph" />
                        {/* The ticket's status, not the window: the frame's × closes the window. */}
                        <span>{said(stored.egregoreProjectId, "Close ticket")}</span>
                      </button>
                    )
                  ) : null
                }
                // Editing in place, Save and Cancel sit under the edited text (below), never off screen.
                editActions={inPlace ? <></> : undefined}
              />
              {closingNotes}
              {ticketPage ? (
                <TicketPage item={selected} hasChildren={subtasks.length > 0} ownerName={ownerName} project={storedProject} track={storedTrack?.name}
                  onLinkProject={projects.length && !changingStatus && !closeAction.busy ? () => {
                    setTab("Details");
                    onEdit();
                  } : undefined}
                  manager={manager}
                  editing={editing} threadRequest={threadOpenRequest}
                  story={story}
                  subtasks={renderSubtask && (subtasks.length || onAddSubtask) ? <TaskSubtasks story={selected} subtasks={subtasks} depth={depth} renderOpen={renderSubtask} onOpenOwn={onOpenOwn}
                      compact shownCount={SUBTASKS_SHOWN} onAdd={onAddSubtask} /> : null}
                  comments={<div className="lens-task-col-discussion" ref={discussionRef}>
                    <ActionBoardDiscussion
                    review={selected.activeReview}
                    initialThreadRef={initialThreadRef}
                    threadOpenRequest={threadOpenRequest}
                    presentation="card"
                    tight={false}
                    onOwnPage
                    label={said(stored.egregoreProjectId, "Ticket comments")}
                    entryAction={comment => <FileFollowUp item={selected} source={comment.alias}
                      sourceLabel={comment.alias && !comment.address ? `Comment ${comment.alias}` : "Comment"}
                      author={comment.author.kind === "user" ? "You" : comment.author.label} body={comment.body}/>}
                    subject={commentSubject}
                    delivery={commentDelivery}
                  />
                  </div>}
                  related={<ActionBoardAssociations ticketPage item={selected} onOpenTask={onOpenTask} externalDropRequest={fileDropRequest}/>}
                  extensions={<>
                    <ActionBoardUpdates item={selected} composeOnly />
                    {sections?.documents}{sections?.related}{sections?.updates}
                  </>}
                />
              ) : (
              <div className="lens-task-cols" data-wide={placement === "overview-row" || placement === "list-row" ? "true" : undefined}>
                {story}
                <div className="lens-task-col-side">
                  {renderSubtask && subtasks.length ? (
                    <TaskSubtasks story={selected} subtasks={subtasks} depth={depth} renderOpen={renderSubtask} onOpenOwn={onOpenOwn}
                      shownCount={placement === "card" ? CARD_SUBTASKS_SHOWN : SUBTASKS_SHOWN} onAdd={onAddSubtask} />
                  ) : null}
                  {/* Documents and Related, in Operator's order after the subtasks. */}
                  <ActionBoardAssociations
                    item={selected}
                    onOpenTask={onOpenTask}
                    externalDropRequest={fileDropRequest}
                  />
                </div>
                {/* Separate builds fill these, in this order. */}
                {sections?.documents ? <div className="lens-task-section" data-section="documents">{sections.documents}</div> : null}
                {sections?.related ? <div className="lens-task-section" data-section="related">{sections.related}</div> : null}
                {sections?.updates ? <div className="lens-task-section" data-section="updates">{sections.updates}</div> : null}
                <div className="lens-task-col-discussion" ref={discussionRef}>
                  <ActionBoardUpdates item={selected} />
                  <ActionBoardDiscussion
                    initialThreadRef={initialThreadRef}
                    threadOpenRequest={threadOpenRequest}
                    presentation="card"
                    tight={placement === "card"}
                    label={said(stored.egregoreProjectId, "Ticket comments")}
                    subject={commentSubject}
                    delivery={commentDelivery}
                  />
                </div>
              </div>
              )}
          </div>
        </div>
        {form && (
          <div className="lens-board-detail-footer">
            {!showHeader && dirty && <Pill tone="amber">Unsaved</Pill>}
            <Button size="sm" variant="primary" disabled={!dirty} onClick={onSave}>Save</Button>
            <Button size="sm" variant="ghost" disabled={pendingSave} onClick={onCancel}>Cancel</Button>
          </div>
        )}
        {dialogs}
      </div>}
    </aside>
  );
  return <ProjectReferenceScope inActionBoard={!outsideBoard} ticketTarget={outsideBoard ? "popup" : "rail"} projectId={stored.egregoreProjectId || null}>
    <CommentPanelStateProvider kept>{detail}</CommentPanelStateProvider>
  </ProjectReferenceScope>;
}
