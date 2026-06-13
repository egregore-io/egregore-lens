import {
  Code2,
  FolderTree,
  Loader2,
  Save,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  Suspense,
  useState,
  type ReactNode,
} from "react";
import type {
  FileTreeNode,
  ShellState,
  WorkspaceFileReadResult,
} from "@/lib/types";
import { Button } from "@/ui/design/primitives";
import {
  CodeMirrorViewer,
  createExtensionStorage,
  exitProjectCodingMode,
  FileTreePane,
  getProject,
  listProjectDocs,
  readWorkspaceFile,
  readProjectDoc,
  type ExtensionSurfaceRenderProps,
  type ProjectDetail,
  type ProjectDoc,
  type ProjectDocSummary,
  type ProjectResource,
  PROJECT_CODING_WORKBENCH_VIEW_ID,
  useExplorerSurfaceState,
  useExtensionSessionStore,
  useScaffoldPort,
  writeProjectDoc,
} from "@/ui/extensions/host";
import { requestWorkbenchViewDeactivation } from "@/ui/workbench/routing";
import {
  codingAgentTabLabel,
  codingFileIsPreviewOnly,
  codingPreviewOnlyReason,
  codingGateStatus,
  codingLanguageLabel,
  codingPlanTasksFromMarkdown,
  codingPathWithinResource,
  codingTreeForResource,
  countModifiedTreeFiles,
  codingRepoResources,
  codingResourceIsReadOnly,
  codingResourcePath,
  codingScaffoldResultFailed,
  codingScaffoldTaskIdFromResult,
  defaultCodingRepoResource,
  hasCodingSaveConflict,
  hasCodingTextSaveConflict,
  toggleCodingPlanTask,
} from "./projectCodingModel";
import {
  CODING_GIT_REFRESH_EVENT,
  CODING_GIT_SUMMARY_EVENT,
  CODING_PLAN_TASK_TOGGLE_EVENT,
  CODING_PLAN_TASKS_EVENT,
  CODING_PLAN_TASKS_REQUEST_EVENT,
  dispatchCodingEvent,
  listenCodingEvent,
  type CodingGitSummary,
  type CodingPlanTaskTogglePayload,
} from "./projectCodingEvents";

const codingStorage = createExtensionStorage("project-coding");
const repoChoiceKey = (sessionId: string) => `repo-choice:v1:${sessionId}`;

type CodingTabKind = "plan" | "file";

type CodingFileTab = {
  agentLabel: string;
  file: WorkspaceFileReadResult;
  draft: string;
  live: boolean;
  openedBy: "agent" | "user";
  savedContent: string;
};

export function ProjectCodingSurface({ pane }: ExtensionSurfaceRenderProps) {
  const {
    activeProfile,
    activeSessionMeta,
    actions: sessionActions,
  } = useExtensionSessionStore();
  const projectId = stringParam(pane.params?.projectId);
  const sessionId = stringParam(pane.params?.sessionId);
  const projectName = stringParam(pane.params?.projectName) || "Project";
  const sessionTitle = stringParam(pane.params?.sessionTitle) || "session";
  const [projectDetail, setProjectDetail] = useState<ProjectDetail | null>(null);
  const [selectedResourceId, setSelectedResourceId] = useState("");
  const [plans, setPlans] = useState<ProjectDocSummary[]>([]);
  const [activeSlug, setActiveSlug] = useState("");
  const [doc, setDoc] = useState<ProjectDoc | null>(null);
  const [draft, setDraft] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [activeTabKind, setActiveTabKind] = useState<CodingTabKind>("plan");
  const [activeFilePath, setActiveFilePath] = useState("");
  const [fileTabs, setFileTabs] = useState<Record<string, CodingFileTab>>({});
  // The Changes/Tasks panels own git inspection; they publish a summary for
  // the status bar over the projectCodingEvents bridge.
  const [gitSummary, setGitSummary] = useState({ branch: "", changedCount: 0 });
  const [taskBusy, setTaskBusy] = useState("");
  const [cursorPosition, setCursorPosition] = useState({ line: 1, column: 1 });
  const [loadedUpdatedAt, setLoadedUpdatedAt] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState("");
  const [conflict, setConflict] = useState("");
  const pendingUserOpenPathsRef = useRef(new Set<string>());
  const explorerBinding = useMemo(
    () =>
      sessionId
        ? {
            surfaceId: "project-coding-file-tree",
            sessionId,
            scaffoldKey: "file_manager",
            mode: "pinned-session" as const,
            direction: "bidirectional" as const,
          }
        : null,
    [sessionId],
  );
  const explorer = useExplorerSurfaceState(explorerBinding);
  const shellBinding = useMemo(
    () =>
      sessionId
        ? {
            surfaceId: "project-coding-shell-status",
            sessionId,
            scaffoldKey: "shell",
            mode: "pinned-session" as const,
            direction: "state" as const,
          }
        : null,
    [sessionId],
  );
  const shellScaffolds = useScaffoldPort(shellBinding);
  const shellState = shellScaffolds.getScaffold("shell")?.state as
    | ShellState
    | undefined;
  const activePlan = useMemo(
    () => plans.find((plan) => plan.slug === activeSlug) ?? null,
    [activeSlug, plans],
  );
  const repoResources = useMemo(
    () => codingRepoResources(projectDetail?.resources ?? []),
    [projectDetail?.resources],
  );
  const selectedResource = useMemo<ProjectResource | null>(
    () => defaultCodingRepoResource(repoResources, selectedResourceId),
    [repoResources, selectedResourceId],
  );
  const editorReadOnly = codingResourceIsReadOnly(selectedResource);
  const selectedResourcePath = codingResourcePath(selectedResource);
  const codingTree = useMemo(
    () => codingTreeForResource(explorer.tree, selectedResourcePath),
    [explorer.tree, selectedResourcePath],
  );
  const modifiedFileCount = useMemo(
    () => countModifiedTreeFiles(codingTree),
    [codingTree],
  );
  const planTasks = useMemo(
    () => codingPlanTasksFromMarkdown(draft),
    [draft],
  );
  const activeFileTab = activeFilePath ? fileTabs[activeFilePath] ?? null : null;
  const openFileTabs = useMemo(() => Object.values(fileTabs), [fileTabs]);
  const agentTabLabel = codingAgentTabLabel({
    activeProfileName: activeProfile?.bundle.name ?? activeProfile?.profile_id ?? null,
    activeSession: activeSessionMeta,
    fallback: sessionTitle,
    sessionId,
  });
  const activeEditorPath =
    activeTabKind === "file" ? activeFileTab?.file.path : doc?.path;
  const activeEditorContents =
    activeTabKind === "file" ? activeFileTab?.draft ?? "" : draft;
  const activeFilePreviewOnly =
    activeTabKind === "file" && codingFileIsPreviewOnly(activeFileTab?.file);
  // Repo trust is repo-resource scoped: it locks file tabs only. Plan tabs
  // live in the project workspace and stay editable regardless.
  const activeEditorLocked =
    activeTabKind === "file" && (editorReadOnly || activeFilePreviewOnly);
  const activeLanguageLabel = codingLanguageLabel(activeEditorPath);
  const gateStatus = codingGateStatus(shellState?.command_history ?? []);
  const dirty = activeTabKind === "file"
    ? Boolean(activeFileTab && activeFileTab.draft !== activeFileTab.savedContent)
    : Boolean(doc && draft !== savedContent);

  useEffect(() => {
    if (!sessionId) return;
    void sessionActions.selectSession(sessionId);
  }, [sessionActions, sessionId]);

  useEffect(() => {
    if (!projectId) return;
    let cancelled = false;
    setLoading(true);
    setStatus("");
    Promise.all([getProject(projectId), listProjectDocs(projectId, "plans")])
      .then(([detail, result]) => {
        if (cancelled) return;
        const lastResourceId = sessionId
          ? codingStorage.readText(repoChoiceKey(sessionId))
          : null;
        const initialResourceId =
          defaultCodingRepoResource(detail.resources, lastResourceId)?.id ?? "";
        if (sessionId && initialResourceId) {
          codingStorage.writeText(repoChoiceKey(sessionId), initialResourceId);
        }
        setProjectDetail(detail);
        setSelectedResourceId(initialResourceId);
        setPlans(result.docs);
        setActiveSlug((current) => current || result.docs[0]?.slug || "");
      })
      .catch((error) => {
        if (!cancelled) setStatus(errorMessage(error, "Could not load plans."));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, sessionId]);

  useEffect(() => {
    if (!projectId || !activeSlug) {
      setDoc(null);
      setDraft("");
      setSavedContent("");
      setLoadedUpdatedAt(0);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setConflict("");
    readProjectDoc(projectId, "plans", activeSlug)
      .then((nextDoc) => {
        if (cancelled) return;
        setDoc(nextDoc);
        setDraft(nextDoc.content);
        setSavedContent(nextDoc.content);
        setLoadedUpdatedAt(nextDoc.updated_at);
        setStatus("");
      })
      .catch((error) => {
        if (!cancelled) setStatus(errorMessage(error, "Could not open plan."));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSlug, projectId]);

  useEffect(() => {
    const file = explorer.activeFile;
    if (!file) return;
    const userOpened = pendingUserOpenPathsRef.current.has(file.path);
    pendingUserOpenPathsRef.current.delete(file.path);
    setFileTabs((current) => ({
      ...current,
      [file.path]: {
        agentLabel: current[file.path]?.agentLabel ?? agentTabLabel,
        file,
        draft: current[file.path]?.draft ?? file.contents,
        live: userOpened ? false : current[file.path]?.live ?? false,
        openedBy: userOpened ? "user" : current[file.path]?.openedBy ?? "user",
        savedContent: current[file.path]?.savedContent ?? file.contents,
      },
    }));
    setActiveFilePath(file.path);
    setActiveTabKind("file");
  }, [agentTabLabel, explorer.activeFile]);

  useEffect(() => {
    if (!explorer.openFiles.length) return;
    setFileTabs((current) => {
      let changed = false;
      const next = { ...current };
      for (const file of explorer.openFiles) {
        const existing = next[file.path];
        if (existing) {
          if (existing.file.contents === file.contents) continue;
          next[file.path] = {
            ...existing,
            file,
            draft:
              existing.draft === existing.savedContent ? file.contents : existing.draft,
            savedContent:
              existing.draft === existing.savedContent
                ? file.contents
                : existing.savedContent,
          };
          changed = true;
          continue;
        }
        const userOpened = pendingUserOpenPathsRef.current.has(file.path);
        next[file.path] = {
          agentLabel: agentTabLabel,
          file,
          draft: file.contents,
          live: !userOpened,
          openedBy: userOpened ? "user" : "agent",
          savedContent: file.contents,
        };
        changed = true;
      }
      return changed ? next : current;
    });
  }, [agentTabLabel, explorer.openFiles]);

  // Event bridge to the Changes/Tasks panels surface (right region): they
  // publish the git summary for the status bar; we publish the active plan's
  // checkbox steps and honor their toggle requests.
  useEffect(() => {
    return listenCodingEvent<CodingGitSummary>(
      CODING_GIT_SUMMARY_EVENT,
      (summary) => {
        if (summary?.sessionId !== sessionId) return;
        setGitSummary({
          branch: summary.branch ?? "",
          changedCount: summary.changedCount ?? 0,
        });
      },
    );
  }, [sessionId]);

  useEffect(() => {
    const publish = () =>
      dispatchCodingEvent(CODING_PLAN_TASKS_EVENT, {
        sessionId,
        tasks: planTasks,
        docReady: Boolean(doc),
      });
    publish();
    return listenCodingEvent(CODING_PLAN_TASKS_REQUEST_EVENT, publish);
  }, [doc, planTasks, sessionId]);

  const persistPlanContent = useCallback(
    async (nextContent: string): Promise<ProjectDoc | null> => {
      if (!projectId || !doc || !sessionId) return null;
      setSaving(true);
      setConflict("");
      setStatus("Checking for disk changes...");
      try {
        const latest = await readProjectDoc(projectId, doc.kind, doc.slug);
        if (
          hasCodingSaveConflict({
            latestContent: latest.content,
            latestUpdatedAt: latest.updated_at,
            loadedUpdatedAt,
            savedContent,
          })
        ) {
          setConflict(
            "This plan changed on disk after you opened it. Reload before saving.",
          );
          setStatus("Save blocked by conflict.");
          return null;
        }
        setStatus("Saving through file_manager...");
        try {
          await sessionActions.invokeScaffold("file_manager", "write", {
            content: nextContent,
            path: doc.path,
          });
        } catch (error) {
          setStatus(
            `${errorMessage(error, "file_manager save failed.")} Saving through project docs...`,
          );
          await writeProjectDoc(projectId, doc.kind, doc.slug, nextContent, {
            session_id: sessionId,
          });
        }
        const refreshed = await readProjectDoc(projectId, doc.kind, doc.slug);
        setDoc(refreshed);
        setDraft(refreshed.content);
        setSavedContent(refreshed.content);
        setLoadedUpdatedAt(refreshed.updated_at);
        setStatus("Saved.");
        dispatchCodingEvent(CODING_GIT_REFRESH_EVENT, { sessionId });
        return refreshed;
      } catch (error) {
        setStatus(errorMessage(error, "Save failed."));
        return null;
      } finally {
        setSaving(false);
      }
    },
    [
      doc,
      loadedUpdatedAt,
      projectId,
      savedContent,
      sessionActions,
      sessionId,
    ],
  );

  const save = useCallback(
    async (nextContent = activeEditorContents) => {
      if (!sessionId || saving) return;
      if (activeTabKind === "file") {
        const fileTab = activeFileTab;
        if (!fileTab) return;
        if (editorReadOnly) return;
        // A preview-only buffer (truncated or binary read) must never be
        // written back: it would replace the full file with the preview.
        if (codingFileIsPreviewOnly(fileTab.file)) {
          setStatus(codingPreviewOnlyReason(fileTab.file));
          return;
        }
        setSaving(true);
        setConflict("");
        setStatus("Checking for disk changes...");
        try {
          const latest = await readWorkspaceFile(
            fileTab.file.path,
            selectedResourcePath || null,
          );
          if (codingFileIsPreviewOnly(latest)) {
            setConflict(
              "This file grew past the editor preview limit on disk. Reload before saving.",
            );
            setStatus("Save blocked: the buffer no longer holds the full file.");
            return;
          }
          if (
            hasCodingTextSaveConflict({
              latestContent: latest.contents,
              savedContent: fileTab.savedContent,
            })
          ) {
            setConflict(
              "This file changed on disk after you opened it. Reload before saving.",
            );
            setStatus("Save blocked by conflict.");
            return;
          }
          setStatus("Saving through file_manager...");
          await sessionActions.invokeScaffold("file_manager", "write", {
            content: nextContent,
            path: fileTab.file.path,
          });
          const refreshed = await readWorkspaceFile(
            fileTab.file.path,
            selectedResourcePath || null,
          );
          setFileTabs((current) => ({
            ...current,
            [refreshed.path]: {
              agentLabel: current[refreshed.path]?.agentLabel ?? agentTabLabel,
              file: refreshed,
              draft: refreshed.contents,
              live: current[refreshed.path]?.live ?? false,
              openedBy: current[refreshed.path]?.openedBy ?? "user",
              savedContent: refreshed.contents,
            },
          }));
          setStatus("Saved.");
          dispatchCodingEvent(CODING_GIT_REFRESH_EVENT, { sessionId });
        } catch (error) {
          setStatus(errorMessage(error, "Save failed."));
        } finally {
          setSaving(false);
        }
        return;
      }

      await persistPlanContent(nextContent);
    },
    [
      activeEditorContents,
      activeFileTab,
      activeTabKind,
      editorReadOnly,
      persistPlanContent,
      saving,
      sessionActions,
      selectedResourcePath,
      sessionId,
      agentTabLabel,
    ],
  );

  const exit = () => {
    if (sessionId) exitProjectCodingMode(sessionId);
    requestWorkbenchViewDeactivation(PROJECT_CODING_WORKBENCH_VIEW_ID);
  };

  const selectResource = useCallback(
    (resourceId: string) => {
      setSelectedResourceId(resourceId);
      // The panels surface follows this choice through the storage key.
      if (sessionId && resourceId) {
        codingStorage.writeText(repoChoiceKey(sessionId), resourceId);
      }
    },
    [sessionId],
  );

  const openCodingFile = useCallback(
    (node: FileTreeNode) => {
      if (node.is_dir || !node.path) return;
      if (!codingPathWithinResource(node.path, selectedResourcePath)) {
        setStatus("This file is outside the selected repository resource.");
        return;
      }
      setConflict("");
      setStatus("");
      setActiveTabKind("file");
      setActiveFilePath(node.path);
      pendingUserOpenPathsRef.current.add(node.path);
      setFileTabs((current) => {
        const existing = current[node.path];
        if (!existing) return current;
        return {
          ...current,
          [node.path]: {
            ...existing,
            live: false,
            openedBy: "user",
          },
        };
      });
      void explorer.openFile(node);
    },
    [explorer, selectedResourcePath],
  );

  const selectFileTab = useCallback(
    (path: string) => {
      setConflict("");
      setActiveTabKind("file");
      setActiveFilePath(path);
      void explorer.selectOpenFile(path);
    },
    [explorer],
  );

  const closeFileTab = useCallback(
    (path: string) => {
      setFileTabs((current) => {
        const next = { ...current };
        delete next[path];
        return next;
      });
      if (activeFilePath === path) {
        const replacement = Object.keys(fileTabs).find((item) => item !== path);
        setActiveFilePath(replacement ?? "");
        if (replacement) {
          void explorer.selectOpenFile(replacement);
        } else {
          setActiveTabKind("plan");
        }
      }
      void explorer.closeOpenFile(path);
    },
    [activeFilePath, explorer, fileTabs],
  );

  const updateActiveDraft = useCallback(
    (nextDraft: string) => {
      if (activeTabKind === "file" && activeFilePath) {
        setFileTabs((current) => {
          const tab = current[activeFilePath];
          if (!tab) return current;
          return {
            ...current,
            [activeFilePath]: { ...tab, draft: nextDraft },
          };
        });
        return;
      }
      setDraft(nextDraft);
    },
    [activeFilePath, activeTabKind],
  );

  const addCompletedTaskToScaffold = useCallback(
    async (subject: string, description = ""): Promise<string> => {
      const result = await sessionActions.invokeScaffold("task_list", "add", {
        activeForm: subject,
        description,
        subject,
      });
      if (codingScaffoldResultFailed(result)) {
        throw new Error(scaffoldResultMessage(result, "Could not add scaffold task."));
      }
      const taskId = codingScaffoldTaskIdFromResult(result);
      if (!taskId) throw new Error("task_list did not return the created task id.");
      const update = await sessionActions.invokeScaffold("task_list", "update_status", {
        id: taskId,
        status: "completed",
      });
      if (codingScaffoldResultFailed(update)) {
        throw new Error(scaffoldResultMessage(update, "Could not complete scaffold task."));
      }
      return taskId;
    },
    [sessionActions],
  );

  const togglePlanTask = useCallback(
    async (task: ReturnType<typeof codingPlanTasksFromMarkdown>[number]) => {
      if (!doc || taskBusy || saving) return;
      const nextDraft = toggleCodingPlanTask(draft, task);
      const previousDraft = draft;
      setTaskBusy(task.id);
      setDraft(nextDraft);
      let mirroredTaskId = "";
      try {
        if (!task.checked) {
          mirroredTaskId = await addCompletedTaskToScaffold(
            task.title,
            `Plan step from ${doc.title}`,
          );
        }
        const saved = await persistPlanContent(nextDraft);
        if (!saved && mirroredTaskId) {
          await sessionActions.invokeScaffold("task_list", "remove", {
            id: mirroredTaskId,
          });
          mirroredTaskId = "";
        }
        if (!saved) setDraft(previousDraft);
      } catch (error) {
        setDraft(previousDraft);
        if (mirroredTaskId) {
          try {
            await sessionActions.invokeScaffold("task_list", "remove", {
              id: mirroredTaskId,
            });
          } catch {
            // The status below tells the user the toggle failed; scaffold
            // cleanup is best-effort because task_list is the runtime owner.
          }
        }
        setStatus(errorMessage(error, "Could not update plan task."));
      } finally {
        setTaskBusy("");
      }
    },
    [
      doc,
      draft,
      addCompletedTaskToScaffold,
      persistPlanContent,
      saving,
      sessionActions,
      taskBusy,
    ],
  );

  // The panels surface renders the plan steps but the editor owns the doc;
  // toggle requests come back over the bridge.
  useEffect(() => {
    return listenCodingEvent<CodingPlanTaskTogglePayload>(
      CODING_PLAN_TASK_TOGGLE_EVENT,
      (payload) => {
        if (payload?.sessionId !== sessionId || !payload.task) return;
        void togglePlanTask(payload.task);
      },
    );
  }, [sessionId, togglePlanTask]);

  return (
    <div className="lens-project-coding">
      <header className="lens-project-coding-header">
        <div className="lens-project-coding-title">
          <span className="lens-project-coding-glyph">
            <Code2 className="lens-projects-button-icon" />
          </span>
          <span>
            <span className="lens-project-coding-kicker">{projectName}</span>
            <strong>Coding Mode</strong>
          </span>
        </div>
        <div className="lens-project-coding-session lens-project-coding-truncate">
          {sessionTitle}
        </div>
        <Button size="sm" variant="outline" onClick={exit}>
          <X className="lens-projects-button-icon" />
          Exit
        </Button>
      </header>
      <main className="lens-project-coding-grid">
        <section className="lens-project-coding-pane" data-pane="tree">
          <PaneTitle icon={<FolderTree className="lens-projects-button-icon" />} label="Files" />
          <div className="lens-project-coding-repo-picker">
            <label className="lens-project-coding-label">
              <span>Repository</span>
              <select
                className="lens-project-coding-select"
                value={selectedResource?.id ?? ""}
                onChange={(event) => selectResource(event.target.value)}
              >
                {repoResources.length ? (
                  repoResources.map((resource) => (
                    <option key={resource.id} value={resource.id}>
                      {resource.label || resource.path || resource.uri}
                    </option>
                  ))
                ) : (
                  <option value="">No repo resources</option>
                )}
              </select>
            </label>
            {selectedResource ? (
              <div className="lens-project-coding-resource">
                <strong>{selectedResource.label}</strong>
                <span className="lens-project-coding-truncate" title={selectedResourcePath}>
                  {selectedResourcePath || "No local path"}
                </span>
                <span data-readonly={editorReadOnly ? "true" : "false"}>
                  {editorReadOnly ? "read-only" : selectedResource.trust_level || "trusted"}
                </span>
              </div>
            ) : null}
          </div>
          <div className="lens-project-coding-tree">
            <FileTreePane
              tree={codingTree}
              loading={explorer.treeLoading}
              error={explorer.treeError}
              activePath={activeTabKind === "file" ? activeFilePath : null}
              onOpenFile={openCodingFile}
            />
          </div>
        </section>
        <section className="lens-project-coding-pane" data-pane="editor">
          <div className="lens-project-coding-tabs">
            {plans.length ? (
              plans.slice(0, 6).map((plan) => (
                <button
                  key={plan.slug}
                  className="lens-project-coding-tab"
                  data-active={
                    activeTabKind === "plan" && plan.slug === activeSlug
                      ? "true"
                      : "false"
                  }
                  type="button"
                  title={plan.title}
                  onClick={() => {
                    setActiveTabKind("plan");
                    setActiveSlug(plan.slug);
                  }}
                >
                  {plan.title}
                  {activeTabKind === "plan" && dirty && plan.slug === activeSlug ? (
                    <span className="lens-project-coding-dirty" aria-hidden="true" />
                  ) : null}
                </button>
              ))
            ) : (
              <span className="lens-project-coding-tab" data-active="true">
                No plans
              </span>
            )}
            {openFileTabs.map((tab) => (
              <div
                key={tab.file.path}
                className="lens-project-coding-tab lens-project-coding-file-tab"
                data-active={
                  activeTabKind === "file" && tab.file.path === activeFilePath
                    ? "true"
                    : "false"
                }
                title={tab.file.path}
              >
                <button
                  className="lens-project-coding-tab-main"
                  type="button"
                  onClick={() => selectFileTab(tab.file.path)}
                >
                  <span>{fileName(tab.file.path)}</span>
                  <span className="lens-project-coding-tab-path">
                    {fileExtension(tab.file.path)}
                  </span>
                </button>
                {tab.draft !== tab.savedContent ? (
                  <span className="lens-project-coding-dirty" aria-hidden="true" />
                ) : null}
                {tab.live ? (
                  <span
                    className="lens-project-coding-live-badge"
                    title={`Opened by ${tab.agentLabel}`}
                  >
                    {tab.agentLabel}
                  </span>
                ) : null}
                <button
                  aria-label={`Close ${fileName(tab.file.path)}`}
                  className="lens-project-coding-tab-close"
                  type="button"
                  title={`Close ${fileName(tab.file.path)}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    closeFileTab(tab.file.path);
                  }}
                >
                  <X className="lens-projects-button-icon" />
                </button>
              </div>
            ))}
            <Button
              size="xs"
              variant="outline"
              disabled={
                !dirty ||
                saving ||
                activeEditorLocked ||
                (activeTabKind === "plan" ? !doc : !activeFileTab)
              }
              title={
                activeFilePreviewOnly
                  ? codingPreviewOnlyReason(activeFileTab?.file)
                  : activeEditorLocked
                    ? "Selected repo is read-only"
                    : "Save the active file"
              }
              onClick={() => void save()}
            >
              {saving ? (
                <Loader2 className="lens-projects-button-icon lens-projects-spin" />
              ) : (
                <Save className="lens-projects-button-icon" />
              )}
              Save
            </Button>
          </div>
          {activeEditorPath ? (
            <div className="lens-project-coding-editor" data-empty="false">
              {activeFilePreviewOnly ? (
                <div className="lens-project-coding-preview-banner" role="status">
                  {codingPreviewOnlyReason(activeFileTab?.file)}
                </div>
              ) : null}
              <Suspense
                fallback={
                  <div className="lens-project-coding-empty">Loading editor...</div>
                }
              >
                <CodeMirrorViewer
                  key={activeEditorPath}
                  contents={activeEditorContents}
                  editable={!activeEditorLocked}
                  path={activeEditorPath}
                  onChange={updateActiveDraft}
                  onCursorChange={setCursorPosition}
                  onSave={save}
                />
              </Suspense>
            </div>
          ) : (
            <div className="lens-project-coding-editor" data-empty="true">
              <Code2 className="lens-project-coding-editor-icon" />
              <h2>{loading ? "Loading plan" : "No editable plan yet"}</h2>
              <p>
                Create or sync a Project Wiki plan to open it as the first
                Coding Mode tab.
              </p>
            </div>
          )}
        </section>
      </main>
      <footer className="lens-project-coding-status">
        <span>
          {activeTabKind === "file"
            ? fileName(activeFilePath)
            : activePlan?.title ?? (projectId || "project")}
        </span>
        {selectedResource ? (
          <span>{editorReadOnly ? "read-only repo" : selectedResource.label}</span>
        ) : null}
        {dirty ? <span>unsaved</span> : <span>saved</span>}
        {conflict ? <span data-tone="danger">{conflict}</span> : null}
        {status ? <span>{status}</span> : null}
        <span>{gitSummary.branch ? `branch ${gitSummary.branch}` : "branch unknown"}</span>
        <span>{gitSummary.changedCount || modifiedFileCount} changed files</span>
        <span>{activeLanguageLabel}</span>
        <span>Ln {cursorPosition.line}, Col {cursorPosition.column}</span>
        <span>{gateStatus}</span>
      </footer>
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

function fileExtension(path: string): string {
  const name = fileName(path);
  const extension = name.includes(".") ? name.split(".").pop() : "";
  return extension ? extension.toUpperCase() : "TXT";
}
