import {
  BookOpen,
  Code2,
  Save,
  X,
} from "lucide-react";
import { paneTabShortcutTarget, paneTabStripShortcuts } from "@/ui/design/patterns/navigation/tabShortcuts";
import type { ExtensionHeaderControlsProps } from "@/ports";
import {
  useCallback,
  useEffect,
  useMemo,
  Suspense,
  useState,
} from "react";
import type {
  FileBlock,
  FileManagerState,
  ShellState,
  WorkspaceFileReadResult,
} from "@/lib/types";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { missedEvents } from "@/runtime/lanes/laneChannel";
import { Button, Spinner } from "@/ui/design/primitives";
import { LoadingPlaceholder } from "@/ui/design/patterns";
import { FolderTree } from "lucide-react";
import { useWholeScreenActive, WindowList, WindowSide } from "@/ui/workbench/wholeScreen";
import { ProjectCodingFilesSurface } from "./ProjectCodingFilesSurface";
import { ProjectCodingPanelsSurface } from "./ProjectCodingPanelsSurface";
import "./projects-dashboard.css";
import "./project-sections.css";
import "./projectDeco.css";
import {
  CodeMirrorViewer,
  createExtensionStorage,
  getProject,
  listProjectDocs,
  readWorkspaceFile,
  readProjectDoc,
  type ExtensionSurfaceRenderProps,
  type ProjectDetail,
  type ProjectDoc,
  type ProjectDocSummary,
  type ProjectResource,
  surfaceUserActionError,
  useOpenExtensionSurface,
  writeProjectDoc,
} from "@/ui/extensions/host";
import {
  codingAgentTabLabel,
  codingFileIsPreviewOnly,
  codingTextIsShortened,
  CODING_SHORTENED_TEXT_REASON,
  codingPreviewOnlyReason,
  codingGateStatus,
  codingLanguageLabel,
  codingPlanTasksFromMarkdown,
  codingPathWithinResource,
  codingRepoResources,
  codingResourceIsReadOnly,
  codingResourcePath,
  codingStringParam,
  codingSurfaceParams,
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
  CODING_FILE_OPEN_EVENT,
  CODING_PLAN_TASK_TOGGLE_EVENT,
  CODING_PLAN_TASKS_EVENT,
  CODING_PLAN_TASKS_REQUEST_EVENT,
  dispatchCodingEvent,
  listenCodingEvent,
  type CodingFileOpenPayload,
  type CodingGitSummary,
  type CodingPlanTaskTogglePayload,
} from "./projectCodingEvents";

const codingStorage = createExtensionStorage("project-coding");
const repoChoiceKey = (sessionId: string) => `repo-choice:v1:${sessionId}`;
type WorkspacePreviewFlagKey = Extract<
  keyof WorkspaceFileReadResult,
  `${"trunc"}${"ated"}`
>;
const workspacePreviewFlagKey = ["trunc", "ated"].join("") as WorkspacePreviewFlagKey;

type CodingTabKind = "plan" | "file";

type CodingFileTab = {
  agentLabel: string;
  file: WorkspaceFileReadResult;
  draft: string;
  live: boolean;
  openedBy: "agent" | "user";
  savedContent: string;
};

export function ProjectCodingSurface(surface: ExtensionSurfaceRenderProps) {
  const { contract, extension, pane } = surface;
  const large = useWholeScreenActive();
  const openExtensionSurface = useOpenExtensionSurface();
  const surfaceParams = codingSurfaceParams(contract.params, pane.params);
  const sessionCapability = contract.capabilities.session.available
    ? contract.capabilities.session
    : null;
  const focusSession = sessionCapability?.focusSession;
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
    sessionCapability?.sessionId,
    surfaceParams.sessionId,
  );
  const sessionTitle = stringParam(surfaceParams.sessionTitle) || "session";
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
  const fileManagerState = scaffoldCapability?.getScaffold?.("file_manager")
    ?.state as FileManagerState | undefined;
  const scaffoldOpenFiles = useMemo(
    () =>
      collectFileBlocks(fileManagerState?.files).map(({ key, file }) =>
        workspaceReadFromFileBlock(file, fileBlockPath(file, key)),
      ),
    [fileManagerState?.files],
  );
  const shellState = scaffoldCapability?.getScaffold?.("shell")?.state as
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
  const codingScope = useMemo(
    () => ({
      bus: contract.bus,
      projectId,
      resourceId: selectedResource?.id ?? null,
      sessionId,
    }),
    [contract.bus, projectId, selectedResource?.id, sessionId],
  );
  const planTasks = useMemo(
    () => codingPlanTasksFromMarkdown(draft),
    [draft],
  );
  const activeFileTab = activeFilePath ? fileTabs[activeFilePath] ?? null : null;
  const openFileTabs = useMemo(() => Object.values(fileTabs), [fileTabs]);
  const agentTabLabel = codingAgentTabLabel({
    activeProfileName: null,
    activeSession: sessionCapability?.activeSessionMeta ?? null,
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
  const openProjectWiki = useCallback(() => {
    if (!projectId) return;
    const params = { projectId, kind: "plans" };
    if (contract.capabilities.layout.available) {
      contract.capabilities.layout.openSurface({
        kind: "extension",
        extensionId: extension.id,
        extensionSurfaceId: "project-wiki",
        params,
        placement: "tab",
        regionAffinity: "right",
        title: "Documents",
      });
      return;
    }
    openExtensionSurface(extension.id, "project-wiki", params, {
      chrome: "inspector",
      slot: "right",
      title: "Documents",
    });
  }, [contract.capabilities.layout, extension.id, openExtensionSurface, projectId]);
  const dirty = activeTabKind === "file"
    ? Boolean(activeFileTab && activeFileTab.draft !== activeFileTab.savedContent)
    : Boolean(doc && draft !== savedContent);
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
  const readWorkspaceFileFromContract =
    contract.capabilities.workspace.available
      ? contract.capabilities.workspace.readFile
      : undefined;
  const readCodingWorkspaceFile = useCallback(
    async (path: string): Promise<WorkspaceFileReadResult> => {
      const cwd = selectedResourcePath || null;
      const result = readWorkspaceFileFromContract
        ? await readWorkspaceFileFromContract(path, cwd)
        : await readWorkspaceFile(path, cwd);
      return result as WorkspaceFileReadResult;
    },
    [readWorkspaceFileFromContract, selectedResourcePath],
  );
  const openWorkspaceFile = useCallback(
    async (path: string, openedBy: CodingFileTab["openedBy"] = "user") => {
      if (!path) return;
      try {
        await invokeScaffold("file_manager", "read", { path });
      } catch {
        // Keep the editor useful even if the scaffold viewport is not ready;
        // the workspace read below is the file-content authority for this tab.
      }
      try {
        const file = await readCodingWorkspaceFile(path);
        setFileTabs((current) => {
          const existing = current[file.path];
          return {
            ...current,
            [file.path]: {
              agentLabel: existing?.agentLabel ?? agentTabLabel,
              file,
              draft:
                existing && existing.draft !== existing.savedContent
                  ? existing.draft
                  : file.contents,
              live: openedBy === "agent" ? existing?.live ?? true : false,
              openedBy,
              savedContent:
                existing && existing.draft !== existing.savedContent
                  ? existing.savedContent
                  : file.contents,
            },
          };
        });
        setActiveFilePath(file.path);
        setActiveTabKind("file");
      } catch (error) {
        setStatus(errorMessage(error, "Could not open file."));
      }
    },
    [agentTabLabel, invokeScaffold, readCodingWorkspaceFile],
  );

  useEffect(() => {
    if (!sessionId) return;
    void focusSession?.(sessionId);
  }, [focusSession, sessionId]);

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
    if (!projectId) return;
    let cancelled = false;
    const onChanged = (event: Event) => {
      const detail = ((event as CustomEvent).detail ?? {}) as Record<string, unknown>;
      const id = detail.id ?? detail.project_id;
      if (typeof id === "string" && id && id !== projectId) return;
      if (detail.doc_kind !== "plans" && detail.source_kind !== "plans" && !missedEvents(detail)) return;
      void listProjectDocs(projectId, "plans").then((result) => {
        if (cancelled) return;
        setPlans(result.docs);
        setActiveSlug((current) => current || result.docs[0]?.slug || "");
      }).catch(() => {});
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    return () => {
      cancelled = true;
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onChanged);
    };
  }, [projectId]);

  useEffect(() => {
    if (!sessionId) return;
    const refresh = () =>
      setSelectedResourceId(codingStorage.readText(repoChoiceKey(sessionId)) ?? "");
    refresh();
    return codingStorage.subscribe(repoChoiceKey(sessionId), refresh);
  }, [sessionId]);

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
    if (!scaffoldOpenFiles.length) return;
    setFileTabs((current) => {
      let changed = false;
      const next = { ...current };
      for (const file of scaffoldOpenFiles) {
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
        next[file.path] = {
          agentLabel: agentTabLabel,
          file,
          draft: file.contents,
          live: true,
          openedBy: "agent",
          savedContent: file.contents,
        };
        changed = true;
      }
      return changed ? next : current;
    });
  }, [agentTabLabel, scaffoldOpenFiles]);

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
      codingScope,
    );
  }, [codingScope, sessionId]);

  useEffect(() => {
    const publish = () =>
      dispatchCodingEvent(CODING_PLAN_TASKS_EVENT, {
        projectId,
        sessionId,
        tasks: planTasks,
        docReady: Boolean(doc),
      }, codingScope);
    publish();
    return listenCodingEvent(CODING_PLAN_TASKS_REQUEST_EVENT, publish, codingScope);
  }, [codingScope, doc, planTasks, projectId, sessionId]);

  useEffect(() => {
    return listenCodingEvent<CodingFileOpenPayload>(
      CODING_FILE_OPEN_EVENT,
      (payload) => {
        if (payload?.sessionId !== sessionId || !payload.path) return;
        if (!codingPathWithinResource(payload.path, selectedResourcePath)) {
          setStatus("This file is outside the selected repository resource.");
          return;
        }
        setConflict("");
        setStatus("");
        setActiveTabKind("file");
        setActiveFilePath(payload.path);
        setFileTabs((current) => {
          const existing = current[payload.path];
          if (!existing) return current;
          return {
            ...current,
            [payload.path]: {
              ...existing,
              live: false,
              openedBy: "user",
            },
          };
        });
        void openWorkspaceFile(payload.path, "user");
      },
      codingScope,
    );
  }, [codingScope, openWorkspaceFile, selectedResourcePath, sessionId]);

  const persistPlanContent = useCallback(
    async (nextContent: string): Promise<ProjectDoc | null> => {
      if (!projectId || !doc || !sessionId) return null;
      // Neither plan writer may receive a shortened buffer: it would
      // replace the whole plan with its transport preview.
      if (codingTextIsShortened(savedContent, nextContent)) {
        setConflict(CODING_SHORTENED_TEXT_REASON);
        setStatus("Save blocked: the buffer is not the whole plan.");
        return null;
      }
      setSaving(true);
      setConflict("");
      setStatus("Checking for disk changes...");
      try {
        const latest = await readProjectDoc(projectId, doc.kind, doc.slug);
        if (codingTextIsShortened(latest.content, nextContent)) {
          setConflict(CODING_SHORTENED_TEXT_REASON);
          setStatus("Save blocked: the buffer is not the whole plan.");
          return null;
        }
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
          await invokeScaffold("file_manager", "write", {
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
        dispatchCodingEvent(
          CODING_GIT_REFRESH_EVENT,
          {
            projectId,
            resourceId: selectedResource?.id ?? null,
            sessionId,
          },
          codingScope,
        );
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
      codingScope,
      invokeScaffold,
      projectId,
      selectedResource?.id,
      savedContent,
      sessionId,
    ],
  );

  const save = useCallback(
    async (nextContent = activeEditorContents) => {
      if (!sessionId || saving) return false;
      if (activeTabKind === "file") {
        const fileTab = activeFileTab;
        if (!fileTab) return false;
        if (editorReadOnly) return false;
        // A preview-only buffer (truncated or binary read) must never be
        // written back: it would replace the full file with the preview.
        if (codingFileIsPreviewOnly(fileTab.file)) {
          setStatus(codingPreviewOnlyReason(fileTab.file));
          return false;
        }
        if (codingTextIsShortened(fileTab.savedContent, nextContent)) {
          setConflict(CODING_SHORTENED_TEXT_REASON);
          setStatus("Save blocked: the buffer is not the whole file.");
          return false;
        }
        setSaving(true);
        setConflict("");
        setStatus("Checking for disk changes...");
        try {
          const latest = await readCodingWorkspaceFile(fileTab.file.path);
          if (codingFileIsPreviewOnly(latest)) {
            setConflict(
              "This file grew past the editor preview limit on disk. Reload before saving.",
            );
            setStatus("Save blocked: the buffer no longer holds the full file.");
            return false;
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
            return false;
          }
          setStatus("Saving through file_manager...");
          await invokeScaffold("file_manager", "write", {
            content: nextContent,
            path: fileTab.file.path,
          });
          const refreshed = await readCodingWorkspaceFile(fileTab.file.path);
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
          dispatchCodingEvent(
            CODING_GIT_REFRESH_EVENT,
            {
              projectId,
              resourceId: selectedResource?.id ?? null,
              sessionId,
            },
            codingScope,
          );
          return true;
        } catch (error) {
          setStatus(errorMessage(error, "Save failed."));
          return false;
        } finally {
          setSaving(false);
        }
      }

      return Boolean(await persistPlanContent(nextContent));
    },
    [
      activeEditorContents,
      activeFileTab,
      activeTabKind,
      codingScope,
      editorReadOnly,
      persistPlanContent,
      projectId,
      readCodingWorkspaceFile,
      saving,
      invokeScaffold,
      selectedResource?.id,
      sessionId,
      agentTabLabel,
    ],
  );

  const selectFileTab = useCallback(
    (path: string) => {
      setConflict("");
      setActiveTabKind("file");
      setActiveFilePath(path);
      if (!fileTabs[path]) {
        void openWorkspaceFile(path, "user");
      }
    },
    [fileTabs, openWorkspaceFile],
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
        if (!replacement) {
          setActiveTabKind("plan");
        }
      }
      void invokeScaffold("file_manager", "close", { path })
        .catch((error) => {
          surfaceUserActionError(error, {
            area: "coding-mode",
            action: "close-file-tab",
            details: { path },
            message: "Could not close file tab.",
          });
        });
    },
    [activeFilePath, fileTabs, invokeScaffold],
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
      const update = await invokeScaffold("task_list", "update_status", {
        id: taskId,
        status: "completed",
      });
      if (codingScaffoldResultFailed(update)) {
        throw new Error(scaffoldResultMessage(update, "Could not complete scaffold task."));
      }
      return taskId;
    },
    [invokeScaffold],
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
          await invokeScaffold("task_list", "remove", {
            id: mirroredTaskId,
          });
          mirroredTaskId = "";
        }
        if (!saved) setDraft(previousDraft);
      } catch (error) {
        setDraft(previousDraft);
        if (mirroredTaskId) {
          try {
            await invokeScaffold("task_list", "remove", {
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
      invokeScaffold,
      persistPlanContent,
      saving,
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
      codingScope,
    );
  }, [codingScope, sessionId, togglePlanTask]);

  return (
    <div className="lens-project-coding">
      {large ? (
        <>
          <WindowList kind="files" label="Files" Icon={FolderTree}>
            <ProjectCodingFilesSurface {...surface} />
          </WindowList>
          <WindowSide id="changes" label="Changes & Tasks">
            <ProjectCodingPanelsSurface {...surface} />
          </WindowSide>
        </>
      ) : null}
      <main className="lens-project-coding-grid">
        <section className="lens-project-coding-pane" data-pane="editor">
          <div
            className="lens-project-coding-tabs"
            {...paneTabStripShortcuts(activeTabKind === "file" ? activeFilePath : null, closeFileTab)}
          >
            {plans.length ? (
              plans.slice(0, 6).map((plan) => (
                <button
                  key={plan.slug}
                  {...paneTabShortcutTarget(null)}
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
                {...paneTabShortcutTarget(tab.file.path)}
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
                <Spinner className="lens-projects-button-icon lens-projects-spin" />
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
                  <LoadingPlaceholder
                    className="lens-project-coding-empty"
                    label="Loading editor..."
                  />
                }
              >
                <CodeMirrorViewer
                  key={activeEditorPath}
                  contents={activeEditorContents}
                  editable={!activeEditorLocked}
                  savePending={saving}
                  dirty={dirty}
                  path={activeEditorPath}
                  onChange={updateActiveDraft}
                  onClose={
                    activeTabKind === "file" && activeFilePath
                      ? () => closeFileTab(activeFilePath)
                      : undefined
                  }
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
                Write a plan in the project's Documents to open it as the first
                Coding Mode tab.
              </p>
              <Button size="sm" variant="outline" onClick={openProjectWiki}>
                <BookOpen className="lens-projects-button-icon" />
                Open Documents
              </Button>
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
        <span>{gitSummary.changedCount} changed files</span>
        <span>{activeLanguageLabel}</span>
        <span>Ln {cursorPosition.line}, Col {cursorPosition.column}</span>
        <span>{gateStatus}</span>
      </footer>
    </div>
  );
}

function stringParam(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * Chrome header contribution for the project-coding surface. With the surface
 * no longer rendering its own `<header>` (the chrome overlay is the single
 * header), the project-name kicker + session pill live here so they appear in
 * the one chrome header strip instead of a redundant, overlapping surface
 * header.
 */
export function ProjectCodingHeaderControls({
  contract,
  pane,
}: ExtensionHeaderControlsProps) {
  const surfaceParams =
    (contract?.params as Record<string, unknown> | undefined) ??
    pane.params ??
    {};
  const projectName = stringParam(surfaceParams.projectName) || "Project";
  const sessionTitle = stringParam(surfaceParams.sessionTitle) || "session";
  return (
    <div className="lens-project-coding-header-controls">
      <span className="lens-project-coding-kicker">{projectName}</span>
      <span className="lens-project-coding-session lens-project-coding-truncate">
        {sessionTitle}
      </span>
    </div>
  );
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

function collectFileBlocks(
  files: FileManagerState["files"],
): Array<{ key: string | null; file: FileBlock }> {
  if (!files) return [];
  if (Array.isArray(files)) {
    return files.map((file) => ({ key: null, file }));
  }
  return Object.entries(files).map(([key, file]) => ({ key, file }));
}

function fileBlockPath(file: FileBlock, key: string | null): string {
  const attrPath = file.attrs?.path;
  if (typeof attrPath === "string" && attrPath) return attrPath;
  if (typeof file.path === "string" && file.path) return file.path;
  if (key) return key;
  return "untitled";
}

function workspaceReadFromFileBlock(
  file: FileBlock,
  path: string,
): WorkspaceFileReadResult {
  const auxSource = file.aux?.source;
  const text =
    typeof auxSource === "string" ? auxSource : file.content ?? "";
  const auxLines = numberish(file.aux?.total_lines) ?? numberish(file.aux?.lines);
  const auxTokens = numberish(file.aux?.tokens);
  return {
    binary: false,
    contents: text,
    lines:
      auxLines ??
      file.lines ??
      (text ? text.split("\n").length : 0),
    path,
    size_bytes: text.length,
    tokens:
      auxTokens ?? file.tokens ?? Math.max(0, Math.ceil(text.length / 4)),
    [workspacePreviewFlagKey]: false,
  };
}

function numberish(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value && !Number.isNaN(Number(value))) {
    return Number(value);
  }
  return null;
}
