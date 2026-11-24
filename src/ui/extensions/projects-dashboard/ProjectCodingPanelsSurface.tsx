import {
  CheckSquare,
  GitCompareArrows,
  MessageSquare,
  RefreshCw,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { TaskListState } from "@/lib/types";
import { Button } from "@/ui/design/primitives";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import {
  addProjectPlanComment,
  createExtensionStorage,
  getProject,
  getProjectPlanComments,
  listRegisteredProjectIntegrations,
  projectGitChanges,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
  updateActionItem,
  NO_DONE_COLUMN,
  boardIntentCurrent,
  captureBoardIntent,
  dispatchBoardGesture,
  doneColumnOf,
  useActionColumnScopes,
  useActionColumnsRevision,
  type BoardIntent,
  type ExtensionSurfaceRenderProps,
  type PersistedActionItem,
  type ProjectDetail,
  type ProjectGitChange,
  type ProjectPlanCommentsResult,
  type ProjectResource,
  isActionItemDone,
} from "@/ui/extensions/host";
import {
  codingChangeStats,
  codingChangeStatusLabel,
  codingChangeTone,
  codingCodeCommentSlug,
  codingDiffAnchor,
  codingRepoResources,
  codingResourcePath,
  codingScaffoldResultFailed,
  codingScaffoldTaskIdFromResult,
  codingSessionActionItems,
  codingStringParam,
  codingSurfaceParams,
  defaultCodingRepoResource,
  parseCodingDiffLines,
  sortCodingChanges,
  type CodingPlanTask,
} from "./projectCodingModel";
import {
  CODING_GIT_REFRESH_EVENT,
  CODING_GIT_SUMMARY_EVENT,
  CODING_PLAN_TASK_TOGGLE_EVENT,
  CODING_PLAN_TASKS_EVENT,
  CODING_PLAN_TASKS_REQUEST_EVENT,
  dispatchCodingEvent,
  listenCodingEvent,
  type CodingPlanTasksPayload,
} from "./projectCodingEvents";

const codingStorage = createExtensionStorage("project-coding");
const repoChoiceKey = (sessionId: string) => `repo-choice:v1:${sessionId}`;

type PendingDiffComment = {
  line: number | null;
  quote: string;
  side: "old" | "new" | "meta";
};

/** Right-region companion of Coding Mode: the Changes (per-session git diff,
 * line comments) and Tasks panels. State that belongs to the editor (the
 * active plan doc) stays there; this surface coordinates over the
 * projectCodingEvents bridge. */
export function ProjectCodingPanelsSurface({
  contract,
  pane,
}: ExtensionSurfaceRenderProps) {
  const surfaceParams = codingSurfaceParams(contract.params, pane.params);
  const scaffoldCapability = contract.capabilities.scaffold.available
    ? contract.capabilities.scaffold
    : null;
  const projectId = codingStringParam(
    (contract.capabilities.project.available
      ? stringParam(contract.capabilities.project.projectId)
      : undefined),
    surfaceParams.projectId,
  );
  const sessionId = codingStringParam(
    (contract.capabilities.session.available
      ? stringParam(contract.capabilities.session.sessionId)
      : undefined),
    surfaceParams.sessionId,
  );
  const [projectDetail, setProjectDetail] = useState<ProjectDetail | null>(null);
  const [selectedResourceId, setSelectedResourceId] = useState(() =>
    sessionId ? codingStorage.readText(repoChoiceKey(sessionId)) ?? "" : "",
  );
  const [gitChanges, setGitChanges] = useState<ProjectGitChange[]>([]);
  const [activeDiffPath, setActiveDiffPath] = useState("");
  const [gitDiff, setGitDiff] = useState("");
  const [gitDiffTruncated, setGitDiffTruncated] = useState(false);
  const [gitBranch, setGitBranch] = useState("");
  const [gitLoading, setGitLoading] = useState(false);
  const [gitError, setGitError] = useState("");
  const [gitRefreshToken, setGitRefreshToken] = useState(0);
  const [codeComments, setCodeComments] = useState<ProjectPlanCommentsResult | null>(null);
  const [codeCommentsLoading, setCodeCommentsLoading] = useState(false);
  const [codeCommentError, setCodeCommentError] = useState("");
  const [pendingDiffComment, setPendingDiffComment] =
    useState<PendingDiffComment | null>(null);
  const [codeCommentDraft, setCodeCommentDraft] = useState("");
  const [codeCommentSubmitting, setCodeCommentSubmitting] = useState(false);
  const [actionItems, setActionItems] = useState<PersistedActionItem[]>([]);
  const [taskLoading, setTaskLoading] = useState(false);
  const [taskError, setTaskError] = useState("");
  // Freshness and health of the Action Board tickets source, shown beside
  // the tickets it still holds (stale read, or a source call that threw).
  const [ticketsNote, setTicketsNote] = useState("");
  const [taskBusy, setTaskBusy] = useState("");
  const [taskRefreshToken, setTaskRefreshToken] = useState(0);
  const [planTasks, setPlanTasks] = useState<CodingPlanTask[]>([]);
  const [planDocReady, setPlanDocReady] = useState(false);
  const taskListState = scaffoldCapability?.getScaffold?.("task_list")?.state as
    | TaskListState
    | undefined;
  const scaffoldTasks = taskListState?.tasks ?? [];
  const invokeScaffold = useCallback(
    (
      scaffoldType: string,
      operation: string,
      params?: Record<string, unknown>,
    ) => {
      if (!scaffoldCapability?.invokeScaffold) {
        return Promise.reject(
          new Error(`Cannot invoke ${scaffoldType}: scaffold capability unavailable.`),
        );
      }
      return scaffoldCapability.invokeScaffold({
        scaffoldType,
        operation,
        params,
      });
    },
    [scaffoldCapability],
  );

  const repoResources = useMemo<ProjectResource[]>(
    () => codingRepoResources(projectDetail?.resources ?? []),
    [projectDetail?.resources],
  );
  const selectedResource = useMemo<ProjectResource | null>(
    () => defaultCodingRepoResource(repoResources, selectedResourceId),
    [repoResources, selectedResourceId],
  );
  const selectedResourcePath = codingResourcePath(selectedResource);
  const codingScope = useMemo(
    () => ({
      bus: contract.bus,
      projectId,
      resourceId: selectedResource?.id ?? null,
      sessionId,
    }),
    [contract.bus, projectId, selectedResource?.id, sessionId],
  );
  const sortedGitChanges = useMemo(
    () => sortCodingChanges(gitChanges),
    [gitChanges],
  );
  const activeCodeCommentSlug = activeDiffPath
    ? codingCodeCommentSlug(activeDiffPath)
    : "";
  const diffLines = useMemo(() => parseCodingDiffLines(gitDiff), [gitDiff]);
  const openCodeComments = useMemo(
    () => (codeComments?.comments ?? []).filter((comment) => !comment.resolved),
    [codeComments?.comments],
  );
  // Every ticket's board is read BEFORE the open filter (a ticket whose column
  // turns out open is never hidden for good), and the filter runs again when
  // a column's kind arrives: whether a ticket is open is its column's KIND.
  useActionColumnScopes(actionItems.map((item) => item.egregoreProjectId || ""));
  // The tickets as they are NOW: a completion resolves its ticket against them after each await.
  const actionItemsRef = useRef(actionItems);
  actionItemsRef.current = actionItems;
  const columnsRevision = useActionColumnsRevision();
  const sessionActionItems = useMemo(
    () => codingSessionActionItems(actionItems, sessionId, projectId),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a column kind arriving refilters
    [actionItems, projectId, sessionId, columnsRevision],
  );
  // The task list as DISPLAYED: a checkbox carries this visit, its scope and its ticket.
  const shownVisit = captureBoardIntent("", "").visit;
  const extensionRegistryRevision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  // Tickets come from the official Action Board integration's store source,
  // the one the dashboard reads, so they follow every change to the board.
  const actionItemsSource = useMemo(
    () =>
      listRegisteredProjectIntegrations().find(
        ({ extension, integration }) =>
          extension.id === "lens.action-board" && integration.id === "action-board",
      )?.integration.actionItems,
    [extensionRegistryRevision],
  );

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    getProject(projectId)
      .then((detail) => {
        if (!cancelled) setProjectDetail(detail);
      })
      .catch(() => {
        if (!cancelled) setProjectDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // Follow the editor's repo picker through the shared storage key.
  useEffect(() => {
    if (!sessionId) return;
    const refresh = () =>
      setSelectedResourceId(codingStorage.readText(repoChoiceKey(sessionId)) ?? "");
    refresh();
    return codingStorage.subscribe(repoChoiceKey(sessionId), refresh);
  }, [sessionId]);

  useEffect(() => {
    setActiveDiffPath("");
    setGitDiff("");
    setGitError("");
    setCodeComments(null);
    setPendingDiffComment(null);
  }, [selectedResourcePath]);

  // Saves in the editor bump our refresh; mount asks for the plan tasks.
  useEffect(() => {
    const stop = listenCodingEvent<{ sessionId?: string }>(
      CODING_GIT_REFRESH_EVENT,
      (payload) => {
        if (payload?.sessionId !== sessionId) return;
        setGitRefreshToken((current) => current + 1);
      },
      codingScope,
    );
    const stopTasks = listenCodingEvent<CodingPlanTasksPayload>(
      CODING_PLAN_TASKS_EVENT,
      (payload) => {
        if (payload?.sessionId !== sessionId) return;
        setPlanTasks(payload.tasks ?? []);
        setPlanDocReady(Boolean(payload.docReady));
      },
      codingScope,
    );
    dispatchCodingEvent(
      CODING_PLAN_TASKS_REQUEST_EVENT,
      { projectId, resourceId: selectedResource?.id ?? null, sessionId },
      codingScope,
    );
    return () => {
      stop();
      stopTasks();
    };
  }, [codingScope, projectId, selectedResource?.id, sessionId]);

  useEffect(() => {
    const resetGitSummary = () =>
      dispatchCodingEvent(
        CODING_GIT_SUMMARY_EVENT,
        {
          projectId,
          resourceId: selectedResource?.id ?? null,
          sessionId,
          branch: "",
          changedCount: 0,
        },
        codingScope,
      );
    if (!selectedResourcePath) {
      setGitChanges([]);
      setGitDiff("");
      setGitDiffTruncated(false);
      setGitBranch("");
      setGitError("");
      resetGitSummary();
      return;
    }
    let cancelled = false;
    setGitLoading(true);
    projectGitChanges({
      project_id: projectId || null,
      resource_id: selectedResource?.id ?? null,
      repo_path: selectedResourcePath,
      file_path: activeDiffPath || null,
      session_id: sessionId || null,
    })
      .then((result) => {
        if (cancelled) return;
        setGitChanges(result.changes);
        setGitBranch(result.branch);
        setGitDiff(result.diff ?? "");
        setGitDiffTruncated(Boolean(result.diff_truncated));
        setGitError(result.error ?? "");
        dispatchCodingEvent(CODING_GIT_SUMMARY_EVENT, {
          projectId,
          resourceId: selectedResource?.id ?? null,
          sessionId,
          branch: result.branch,
          changedCount: result.changes.length,
        }, codingScope);
        if (
          activeDiffPath &&
          !result.changes.some((change) => change.path === activeDiffPath)
        ) {
          setActiveDiffPath("");
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setGitChanges([]);
          setGitDiff("");
          setGitDiffTruncated(false);
          setGitBranch("");
          setGitError(errorMessage(error, "Could not inspect git changes."));
          resetGitSummary();
        }
      })
      .finally(() => {
        if (!cancelled) setGitLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    activeDiffPath,
    codingScope,
    gitRefreshToken,
    projectId,
    selectedResource?.id,
    selectedResourcePath,
    sessionId,
  ]);

  useEffect(() => {
    if (!projectId || !activeCodeCommentSlug) {
      setCodeComments(null);
      setCodeCommentError("");
      setPendingDiffComment(null);
      return;
    }
    let cancelled = false;
    setCodeCommentsLoading(true);
    getProjectPlanComments(projectId, "code", activeCodeCommentSlug)
      .then((result) => {
        if (cancelled) return;
        setCodeComments(result);
        setCodeCommentError("");
      })
      .catch((error) => {
        if (!cancelled) {
          setCodeComments(null);
          setCodeCommentError(errorMessage(error, "Could not load code comments."));
        }
      })
      .finally(() => {
        if (!cancelled) setCodeCommentsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeCodeCommentSlug, projectId]);

  useEffect(() => {
    if (!actionItemsSource) {
      setActionItems([]);
      setTaskError("");
      setTicketsNote("");
      setTaskLoading(false);
      return;
    }
    const source = actionItemsSource;
    let cancelled = false;
    // Every call into the source is isolated: a throwing tickets source is
    // reported in the Tasks pane and never reaches the rest of the panel.
    const unavailable = (error: unknown) =>
      `Action Board tickets are unavailable: ${errorMessage(error, "the source failed")}`;
    let subscribeNote = "";
    let snapshotNote = "";
    const syncStatus = () => {
      const status = source.readStatus?.();
      setTicketsNote(
        status?.state === "stale"
          ? `Could not refresh tickets (${status.error}). Showing the last loaded tickets.`
          : snapshotNote || subscribeNote,
      );
    };
    const syncSource = () => {
      if (cancelled) return;
      try {
        setActionItems([...source.getSnapshot()]);
        snapshotNote = "";
        syncStatus();
      } catch (error) {
        snapshotNote = unavailable(error);
        setTicketsNote(snapshotNote);
      }
    };
    let unsubscribe: () => void = () => undefined;
    try {
      unsubscribe = source.subscribe(syncSource);
    } catch (error) {
      subscribeNote = unavailable(error);
    }
    syncSource();
    setTaskLoading(true);
    let refreshed: Promise<readonly PersistedActionItem[]>;
    try {
      refreshed = Promise.resolve(source.refresh());
    } catch (error) {
      refreshed = Promise.reject(error);
    }
    refreshed
      .then((items) => {
        if (cancelled) return;
        setActionItems([...items]);
        setTaskError("");
        try {
          syncStatus();
        } catch (error) {
          setTicketsNote(unavailable(error));
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setActionItems([]);
          setTaskError(errorMessage(error, "Could not load action items."));
        }
      })
      .finally(() => {
        if (!cancelled) setTaskLoading(false);
      });
    return () => {
      cancelled = true;
      try {
        unsubscribe();
      } catch (error) {
        console.warn("Could not unsubscribe from the Action Board tickets.", error);
      }
    };
  }, [actionItemsSource, projectId, sessionId, taskRefreshToken]);

  const submitCodeComment = useCallback(() => {
    if (
      !projectId ||
      !sessionId ||
      !activeDiffPath ||
      !activeCodeCommentSlug ||
      !pendingDiffComment ||
      !codeCommentDraft.trim()
    ) {
      return;
    }
    setCodeCommentSubmitting(true);
    setCodeCommentError("");
    void addProjectPlanComment(projectId, "code", activeCodeCommentSlug, {
      anchor: codingDiffAnchor({
        file: activeDiffPath,
        line: pendingDiffComment.line,
        quote: pendingDiffComment.quote,
        side: pendingDiffComment.side,
      }),
      body: codeCommentDraft.trim(),
      quote: pendingDiffComment.quote,
      quote_offset: pendingDiffComment.line,
      round: codeComments?.round ?? null,
      session_id: sessionId,
    })
      .then((result) => {
        setCodeComments(result);
        setCodeCommentDraft("");
        setPendingDiffComment(null);
      })
      .catch((error) => {
        setCodeCommentError(errorMessage(error, "Could not add code comment."));
      })
      .finally(() => setCodeCommentSubmitting(false));
  }, [
    activeCodeCommentSlug,
    activeDiffPath,
    codeCommentDraft,
    codeComments?.round,
    pendingDiffComment,
    projectId,
    sessionId,
  ]);

  // The task_list mirror, step by step, so a partial mirror can be said as
  // it is: the entry is added (its id kept), then marked completed.
  const addScaffoldTask = useCallback(
    async (subject: string, description = ""): Promise<string> => {
      const result = await invokeScaffold("task_list", "add", {
        activeForm: subject,
        description,
        subject,
      });
      if (codingScaffoldResultFailed(result)) {
        throw new Error(scaffoldResultMessage(result, "Could not add scaffold task."));
      }
      const taskId = codingScaffoldTaskIdFromResult(result);
      if (!taskId) throw new Error("task_list did not return the created task id.");
      return taskId;
    },
    [invokeScaffold],
  );
  const completeScaffoldTask = useCallback(
    async (taskId: string): Promise<void> => {
      const update = await invokeScaffold("task_list", "update_status", {
        id: taskId,
        status: "completed",
      });
      if (codingScaffoldResultFailed(update)) {
        throw new Error(scaffoldResultMessage(update, "Could not complete scaffold task."));
      }
    },
    [invokeScaffold],
  );

  // Completing a ticket here carries the row's displayed intent. "Done" is
  // the ticket's board's done-KIND column, resolved from its loaded columns
  // BEFORE any side effect (the task_list mirror included); with none, or once
  // Lens moved on, nothing happens. After EVERY await (the mirror's add, its
  // completion, the board write) the owner and the done kind are checked
  // again: Lens moved on, or the column re-kinded meanwhile, is no
  // completion, and nothing further runs (no board write, no rollback and no
  // report on another visit). A partial mirror is rolled back and said as it
  // is. The board write goes through the one dispatch.
  const completeActionTask = useCallback(
    async (item: PersistedActionItem, intent: BoardIntent) => {
      if (taskBusy) return;
      const scope = item.egregoreProjectId || "";
      const doneTo = doneColumnOf(scope);
      if (!doneTo) {
        setTaskError(NO_DONE_COLUMN);
        return;
      }
      if (!boardIntentCurrent(intent)) return;
      setTaskBusy(item.id);
      setTaskError("");
      // After every await: the ticket is still on this panel in the project it
      // was checked in (resolved NOW, not from the row as rendered), and doneTo
      // is still its board's done-kind column.
      const MOVED_AWAY = "This task moved to another project while it was being completed: it was not marked done.";
      const REKINDED = `${NO_DONE_COLUMN} (The board's done column changed while this was being completed.)`;
      const currentScopeOf = () => {
        const now = actionItemsRef.current.find((candidate) => candidate.id === item.id);
        return now ? now.egregoreProjectId || "" : null;
      };
      const stillHolds = () => {
        if (currentScopeOf() !== scope) throw new Error(MOVED_AWAY);
        if (doneColumnOf(scope) !== doneTo) throw new Error(REKINDED);
      };
      let mirrored = "";
      let mirrorCompleted = false;
      try {
        mirrored = await addScaffoldTask(item.title, item.acceptance_criteria || item.description);
        if (!boardIntentCurrent(intent)) return;
        stillHolds();
        await completeScaffoldTask(mirrored);
        mirrorCompleted = true;
        if (!boardIntentCurrent(intent)) return;
        stillHolds();
        await dispatchBoardGesture(intent, () => updateActionItem(item.id, {
          status: doneTo,
          completedAt: Date.now(),
          updatedAt: Date.now(),
          metadata: {
            ...item.metadata,
            completed_from: "project-coding",
            completed_session_id: sessionId,
          },
        }), {
          writable: () => (doneColumnOf(scope) === doneTo ? null : REKINDED),
          currentScope: currentScopeOf,
        });
        if (!boardIntentCurrent(intent)) return;
        setTaskRefreshToken((current) => current + 1);
      } catch (error) {
        // Another visit: nothing more here (no rollback, no report).
        if (!boardIntentCurrent(intent)) return;
        let mirror = "";
        if (mirrored) {
          // The removal's OUTCOME decides what is said, not only whether it threw:
          // a resolved refusal ({success: false}) or an unreadable answer is no rollback.
          const stays = `stays ${mirrorCompleted ? "completed" : "pending"}`;
          try {
            const removed = await invokeScaffold("task_list", "remove", { id: mirrored });
            const confirmed = Boolean(removed && typeof removed === "object" && (removed as { success?: unknown }).success === true);
            mirror = codingScaffoldResultFailed(removed)
              ? ` Its task_list entry ${mirrored} could not be removed (${scaffoldResultMessage(removed, "refused")}) and ${stays}.`
              : confirmed
                ? ` Its task_list entry ${mirrored} was removed again.`
                : ` Lens could not confirm that its task_list entry ${mirrored} was removed; it may still be ${mirrorCompleted ? "completed" : "pending"}.`;
          } catch (removal) {
            mirror = ` Its task_list entry ${mirrored} may not have been removed (${errorMessage(removal, "no answer")}); it may still be ${mirrorCompleted ? "completed" : "pending"}.`;
          }
          if (!boardIntentCurrent(intent)) return;
        }
        setTaskError(`${errorMessage(error, "Could not complete action item.")}${mirror}`);
      } finally {
        setTaskBusy("");
      }
    },
    [addScaffoldTask, completeScaffoldTask, invokeScaffold, sessionId, taskBusy],
  );

  const toggleScaffoldTask = useCallback(
    async (taskId: string, completed: boolean) => {
      if (taskBusy) return;
      setTaskBusy(taskId);
      setTaskError("");
      try {
        await invokeScaffold("task_list", "update_status", {
          id: taskId,
          status: completed ? "pending" : "completed",
        });
      } catch (error) {
        setTaskError(errorMessage(error, "Could not update scaffold task."));
      } finally {
        setTaskBusy("");
      }
    },
    [invokeScaffold, taskBusy],
  );

  const togglePlanTask = useCallback(
    (task: CodingPlanTask) => {
      // The editor owns the plan doc; it answers with a fresh tasks payload.
      dispatchCodingEvent(
        CODING_PLAN_TASK_TOGGLE_EVENT,
        { projectId, sessionId, task },
        codingScope,
      );
    },
    [codingScope, projectId, sessionId],
  );

  return (
    <div className="lens-project-coding-panels">
      <aside className="lens-project-coding-pane" data-pane="changes">
        <PaneTitle
          icon={<GitCompareArrows className="lens-projects-button-icon" />}
          label="Changes"
        />
        <div className="lens-project-coding-changes-toolbar">
          <span>
            {gitLoading ? "Refreshing" : `${sortedGitChanges.length} files`}
            {gitBranch ? ` · ${gitBranch}` : ""}
          </span>
          <Button
            size="xs"
            variant="ghost"
            title="Refresh changes"
            onClick={() => setGitRefreshToken((current) => current + 1)}
          >
            <RefreshCw
              className={
                gitLoading
                  ? "lens-projects-button-icon lens-projects-spin"
                  : "lens-projects-button-icon"
              }
            />
          </Button>
        </div>
        {gitError ? (
          <div className="lens-project-coding-empty" data-tone="danger">
            {gitError}
          </div>
        ) : null}
        {sortedGitChanges.length ? (
          <div className="lens-project-coding-change-list">
            {sortedGitChanges.map((change) => (
              <button
                key={change.path}
                className="lens-project-coding-change-row"
                data-active={activeDiffPath === change.path ? "true" : "false"}
                type="button"
                title={change.absolute_path}
                onClick={() => setActiveDiffPath(change.path)}
              >
                <span
                  className="lens-project-coding-change-status"
                  data-tone={codingChangeTone(change.status)}
                >
                  {change.status}
                </span>
                <span className="lens-project-coding-change-main">
                  <span>{fileName(change.path)}</span>
                  <span>{change.path}</span>
                </span>
                <span
                  className="lens-project-coding-change-stats"
                  title={codingChangeStatusLabel(change.status)}
                >
                  {change.binary ? "binary" : codingChangeStats(change)}
                </span>
              </button>
            ))}
          </div>
        ) : (
          gitLoading ? (
            <LoadingPlaceholder
              className="lens-project-coding-empty"
              label="Inspecting repository changes..."
            />
          ) : (
            <div className="lens-project-coding-empty">No changes this session.</div>
          )
        )}
        <div className="lens-project-coding-diff" data-empty={!activeDiffPath}>
          {activeDiffPath ? (
            gitDiff ? (
              <div className="lens-project-coding-diff-lines">
                {diffLines.map((line) => (
                  <div
                    key={line.key}
                    className="lens-project-coding-diff-line"
                    data-kind={line.kind}
                  >
                    <span className="lens-project-coding-diff-number">
                      {line.lineNumber ?? ""}
                    </span>
                    {line.lineNumber !== null ? (
                      <button
                        className="lens-project-coding-diff-comment-button"
                        type="button"
                        title="Comment on this line"
                        onClick={() => {
                          setPendingDiffComment({
                            line: line.lineNumber,
                            quote: line.text,
                            side: line.side,
                          });
                          setCodeCommentDraft("");
                        }}
                      >
                        <MessageSquare className="lens-projects-button-icon" />
                      </button>
                    ) : (
                      <span className="lens-project-coding-diff-comment-spacer" />
                    )}
                    <code>{line.text}</code>
                  </div>
                ))}
              </div>
            ) : (
              gitLoading ? (
                <LoadingPlaceholder
                  className="lens-project-coding-empty"
                  label="Loading diff..."
                />
              ) : (
                <div className="lens-project-coding-empty">
                  No textual diff for this file.
                </div>
              )
            )
          ) : (
            <div className="lens-project-coding-empty">
              Select a changed file to review its diff.
            </div>
          )}
          {gitDiffTruncated ? (
            <div className="lens-project-coding-diff-note">Diff preview clipped.</div>
          ) : null}
        </div>
        <div className="lens-project-coding-code-comments">
          <div className="lens-project-coding-code-comments-head">
            <span>
              {codeCommentsLoading
                ? "Loading comments"
                : `${openCodeComments.length} open line comments`}
            </span>
          </div>
          {codeCommentError ? (
            <div className="lens-project-coding-empty" data-tone="danger">
              {codeCommentError}
            </div>
          ) : null}
          {pendingDiffComment ? (
            <section className="lens-project-coding-comment-composer">
              <div className="lens-project-coding-comment-quote">
                {pendingDiffComment.line ? `Line ${pendingDiffComment.line}: ` : ""}
                {pendingDiffComment.quote}
              </div>
              <textarea
                className="lens-project-coding-comment-textarea"
                onChange={(event) => setCodeCommentDraft(event.target.value)}
                placeholder="Leave a code comment"
                rows={3}
                value={codeCommentDraft}
              />
              <div className="lens-project-coding-comment-actions">
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setPendingDiffComment(null);
                    setCodeCommentDraft("");
                  }}
                >
                  <X className="lens-projects-button-icon" />
                  Cancel
                </Button>
                <Button
                  size="xs"
                  disabled={!codeCommentDraft.trim() || codeCommentSubmitting}
                  onClick={submitCodeComment}
                >
                  <MessageSquare className="lens-projects-button-icon" />
                  Add comment
                </Button>
              </div>
            </section>
          ) : null}
          {openCodeComments.length ? (
            <div className="lens-project-coding-code-comment-list">
              {openCodeComments.slice(0, 4).map((comment) => (
                <section key={comment.id} className="lens-project-coding-code-comment">
                  <span>{codeCommentLineLabel(comment.anchor)}</span>
                  {comment.quote ? <code>{comment.quote}</code> : null}
                  <p>{comment.body}</p>
                </section>
              ))}
            </div>
          ) : !pendingDiffComment ? (
            <div className="lens-project-coding-empty">
              Select a diff line to route a comment to this session.
            </div>
          ) : null}
        </div>
        <PaneTitle
          icon={<CheckSquare className="lens-projects-button-icon" />}
          label="Tasks"
        />
        <div className="lens-project-coding-tasks-toolbar">
          <span>
            {taskLoading
              ? "Loading tasks"
              : `${sessionActionItems.length} tickets, ${planTasks.filter((task) => !task.checked).length} open steps, ${scaffoldTasks.length} scaffold`}
          </span>
          <Button
            size="xs"
            variant="ghost"
            title="Refresh tasks"
            onClick={() => setTaskRefreshToken((current) => current + 1)}
          >
            <RefreshCw
              className={
                taskLoading
                  ? "lens-projects-button-icon lens-projects-spin"
                  : "lens-projects-button-icon"
              }
            />
          </Button>
        </div>
        {taskError ? (
          <div className="lens-project-coding-empty" data-tone="danger">
            {taskError}
          </div>
        ) : null}
        {ticketsNote ? (
          <div className="lens-project-coding-empty" data-tone="danger">
            {ticketsNote}
          </div>
        ) : null}
        <div className="lens-project-coding-task-list">
          {sessionActionItems.map((item) => (
            <label key={item.id} className="lens-project-coding-task-row">
              <input
                type="checkbox"
                checked={isActionItemDone(item)}
                disabled={Boolean(taskBusy)}
                onChange={() => void completeActionTask(item, { visit: shownVisit, scope: item.egregoreProjectId || "", target: item.id, columns: false })}
              />
              <span className="lens-project-coding-task-main">
                <span>{item.title}</span>
                <span>{item.status} · {item.priority}</span>
              </span>
            </label>
          ))}
          {scaffoldTasks.map((task) => (
            <label key={task.id} className="lens-project-coding-task-row">
              <input
                type="checkbox"
                checked={task.status === "completed"}
                disabled={Boolean(taskBusy)}
                onChange={() =>
                  void toggleScaffoldTask(task.id, task.status === "completed")
                }
              />
              <span className="lens-project-coding-task-main">
                <span>{task.content}</span>
                <span>task_list · {task.status}</span>
              </span>
            </label>
          ))}
          {planTasks.map((task) => (
            <label key={task.id} className="lens-project-coding-task-row">
              <input
                type="checkbox"
                checked={task.checked}
                disabled={Boolean(taskBusy) || !planDocReady}
                onChange={() => togglePlanTask(task)}
              />
              <span className="lens-project-coding-task-main">
                <span>{task.title}</span>
                <span>{task.checked ? "completed" : `plan line ${task.line + 1}`}</span>
              </span>
            </label>
          ))}
          {!sessionActionItems.length && !planTasks.length && !scaffoldTasks.length ? (
            <div className="lens-project-coding-empty">
              No assigned tickets or active plan steps.
            </div>
          ) : null}
        </div>
      </aside>
    </div>
  );
}

function PaneTitle({
  icon,
  label,
}: {
  icon: ReactNode;
  label: string;
}) {
  return (
    <div className="lens-project-coding-pane-title">
      {icon}
      <span>{label}</span>
    </div>
  );
}

function stringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function scaffoldResultMessage(result: unknown, fallback: string): string {
  if (result && typeof result === "object" && "message" in result) {
    const message = String((result as { message?: unknown }).message || "");
    if (message) return message;
  }
  return fallback;
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function codeCommentLineLabel(anchor: string): string {
  try {
    const decoded = JSON.parse(anchor || "{}") as {
      file?: unknown;
      line?: unknown;
      side?: unknown;
    };
    const file = typeof decoded.file === "string" ? fileName(decoded.file) : "file";
    const line =
      typeof decoded.line === "number" && Number.isFinite(decoded.line)
        ? `:${decoded.line}`
        : "";
    const side = typeof decoded.side === "string" ? ` ${decoded.side}` : "";
    return `${file}${line}${side}`;
  } catch {
    return "code comment";
  }
}
