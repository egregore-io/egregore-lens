/**
 * Thin page hook for the redesigned Jobs page.
 *
 * Reads facts exclusively from per-kind stores (`JobsStore`, `JobHistoryStore`,
 * `ScriptIdentitiesStore`), keeps only ephemeral UI navigation state locally,
 * and returns `{ state, commands }` with data and commands strictly separated.
 * Zero timers, zero polling, zero direct backend calls inside components.
 */

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useJobHistoryFact } from "./jobHistoryStore";
import {
  adoptMachineJob,
  deleteJob,
  runJobNow,
  saveJobDraft,
  setJobEnabled,
  setScriptIdentityState,
  type JobCommandResult,
} from "./jobsPageCommands";
import {
  PROJECT_FILTER_ALL,
  selectJobsPageModel,
  type JobsCategory,
  type JobsGroupId,
  type JobsPageModel,
  type JobsViewMode,
} from "./jobsPageModel";
import { useJobsFact, type JobsScope } from "./jobsStore";
import type { LoopDraft, LoopEntry, LoopsBackend } from "./loopsApi";
import type { NexusUi } from "./runtime";
import { useScriptIdentitiesFact } from "./scriptIdentitiesStore";
import {
  canMutateScriptIdentities,
  scriptIdentitySourceKey,
  type IdentityMutationExpected,
} from "./systemIdentities";

export type UseJobsPageOptions = Readonly<{
  backend: LoopsBackend;
  ui?: NexusUi;
  projectId?: string;
  targets?: readonly string[];
  gatewayUrl?: string;
  targetLabels?: ReadonlyMap<string, string>;
  projectLabels?: ReadonlyMap<string, string>;
  initialQuery?: string;
  narrow?: boolean;
  compactHeight?: boolean;
  /** Optional reference timestamp for deterministic tests; defaults to open time. */
  nowMs?: number;
}>;

export type JobsPageFeedback = Readonly<{
  text: string;
  failed: boolean;
}>;

export type JobsPendingAction = Readonly<{
  kind: "run" | "toggle" | "delete" | "adopt" | "save" | "identity";
  targetId: string;
}>;

export type JobsIdentityScope = Readonly<{
  sourceKey: string;
  expectedGatewayUrl?: string;
  expectedSourceGeneration?: string;
}>;

function readJobsIdentityScope(ui?: NexusUi, gatewayUrl?: string): JobsIdentityScope {
  const snap = ui?.store?.getSnapshot?.();
  return Object.freeze({
    sourceKey: scriptIdentitySourceKey(ui, gatewayUrl),
    ...(ui ? { expectedGatewayUrl: (gatewayUrl ?? snap?.status?.gatewayUrl ?? "").trim() } : {}),
    ...(ui ? { expectedSourceGeneration: snap?.status?.sourceGeneration?.trim() ?? "" } : {}),
  });
}

export type JobsPageState = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  error: string | null;
  observedAt: number | null;
  category: JobsCategory;
  viewMode: JobsViewMode;
  projectFilter: string;
  searchQuery: string;
  selectedJobId: string | null;
  historyStatus: "idle" | "loading" | "ready" | "unavailable";
  historyEntries: readonly LoopEntry[];
  historyObservedAt: number | null;
  identitiesStatus: "idle" | "loading" | "ready" | "unsupported" | "unavailable";
  canMutateIdentities: boolean;
  identitySourceKey: string;
  identityScope: JobsIdentityScope;
  busy: boolean;
  pendingAction: JobsPendingAction | null;
  feedback: JobsPageFeedback;
  model: JobsPageModel;
}>;

export type JobsPageCommands = Readonly<{
  setCategory: (category: JobsCategory) => void;
  setViewMode: (viewMode: JobsViewMode) => void;
  setProjectFilter: (projectFilter: string) => void;
  setSearchQuery: (query: string) => void;
  selectJob: (jobId: string | null) => void;
  expandGroup: (groupId: JobsGroupId) => void;
  jumpToListGroup: (groupId: JobsGroupId) => void;
  clearFeedback: () => void;
  retryLoad: () => void;
  refreshHistory: () => void;
  runJob: (loopId: string, jobName: string) => Promise<JobCommandResult>;
  toggleJobEnabled: (
    loopId: string,
    enabled: boolean,
    jobName: string,
  ) => Promise<JobCommandResult>;
  removeJob: (loopId: string, jobName: string) => Promise<JobCommandResult>;
  adoptJob: (args: Readonly<{
    loopId: string;
    title: string;
    ownerId?: string | null;
  }>) => Promise<JobCommandResult<{ id: string | null }>>;
  saveJob: (args: Readonly<{
    draft: LoopDraft;
    loopId?: string;
  }>) => Promise<JobCommandResult>;
  changeIdentity: (
    name: string,
    action: "revoke" | "restore",
    expected?: IdentityMutationExpected,
  ) => Promise<JobCommandResult>;
}>;

const EMPTY_FEEDBACK: JobsPageFeedback = { text: "", failed: false };

export function useJobsPage(options: UseJobsPageOptions): Readonly<{
  state: JobsPageState;
  commands: JobsPageCommands;
}> {
  const {
    backend,
    ui,
    projectId,
    targets,
    gatewayUrl,
    targetLabels,
    projectLabels,
    initialQuery,
    narrow = false,
    compactHeight = false,
  } = options;

  const scope: JobsScope = useMemo(
    () => ({ projectId, targets, gatewayUrl }),
    [projectId, targets, gatewayUrl],
  );

  const jobsFact = useJobsFact(backend, scope, { ui });
  const identitiesFact = useScriptIdentitiesFact(backend, {
    ui,
    enabled: !projectId,
  });

  const [category, setCategoryState] = useState<JobsCategory>("all");
  const [viewMode, setViewMode] = useState<JobsViewMode>("picture");
  const [projectFilter, setProjectFilter] = useState<string>(PROJECT_FILTER_ALL);
  const [searchQuery, setSearchQuery] = useState<string>(
    () => initialQuery?.trim() ?? "",
  );
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<JobsGroupId>>(
    () => new Set(),
  );
  const [busy, setBusy] = useState(false);
  const [canMutateIdentities, setCanMutateIdentities] = useState(() =>
    canMutateScriptIdentities(ui, gatewayUrl),
  );
  const [identityScope, setIdentityScope] = useState<JobsIdentityScope>(() =>
    readJobsIdentityScope(ui, gatewayUrl),
  );
  useEffect(() => {
    setCanMutateIdentities(canMutateScriptIdentities(ui, gatewayUrl));
    setIdentityScope(readJobsIdentityScope(ui, gatewayUrl));
    if (typeof ui?.store?.subscribe !== "function") return;
    return ui.store.subscribe(() => {
      setCanMutateIdentities(canMutateScriptIdentities(ui, gatewayUrl));
      setIdentityScope(readJobsIdentityScope(ui, gatewayUrl));
    });
  }, [ui, gatewayUrl]);
  const [pendingAction, setPendingAction] = useState<JobsPendingAction | null>(null);
  const [feedback, setFeedback] = useState<JobsPageFeedback>(EMPTY_FEEDBACK);
  const writingRef = useRef(false);
  const openedAtRef = useRef<number>(options.nowMs ?? Date.now());
  const effectiveNowMs = options.nowMs ?? openedAtRef.current;

  useEffect(() => {
    const trimmed = initialQuery?.trim();
    if (trimmed) setSearchQuery(trimmed);
  }, [initialQuery]);

  const model = useMemo(
    () =>
      selectJobsPageModel({
        loops: jobsFact.loops,
        candidates: jobsFact.candidates,
        identities: identitiesFact.identities,
        companionReady: jobsFact.companionReady,
        scheduler: jobsFact.scheduler,
        targetLabels,
        projectLabels,
        category,
        viewMode,
        projectFilter,
        searchQuery: deferredSearchQuery,
        selectedJobId,
        expandedGroups,
        narrow,
        compactHeight,
        nowMs: effectiveNowMs,
      }),
    [
      jobsFact.loops,
      jobsFact.candidates,
      jobsFact.companionReady,
      jobsFact.scheduler,
      identitiesFact.identities,
      targetLabels,
      projectLabels,
      category,
      viewMode,
      projectFilter,
      deferredSearchQuery,
      selectedJobId,
      expandedGroups,
      narrow,
      compactHeight,
      effectiveNowMs,
    ],
  );

  const activeJobId = model.selectedJob?.id ?? null;
  const historyFact = useJobHistoryFact(backend, activeJobId, {
    enabled: Boolean(activeJobId),
  });

  const setCategory = useCallback((next: JobsCategory) => {
    setCategoryState(next);
    setSearchQuery("");
  }, []);

  const expandGroup = useCallback((groupId: JobsGroupId) => {
    setExpandedGroups((prev) => {
      if (prev.has(groupId)) return prev;
      const next = new Set(prev);
      next.add(groupId);
      return next;
    });
  }, []);

  const jumpToListGroup = useCallback((groupId: JobsGroupId) => {
    setCategoryState("all");
    setSearchQuery("");
    setExpandedGroups((prev) => {
      if (prev.has(groupId)) return prev;
      const next = new Set(prev);
      next.add(groupId);
      return next;
    });
  }, []);

  const clearFeedback = useCallback(() => {
    setFeedback(EMPTY_FEEDBACK);
  }, []);

  const runMutation = useCallback(
    async <T,>(
      action: JobsPendingAction,
      work: () => Promise<JobCommandResult<T>>,
      successMessage?: (value: T) => string,
    ): Promise<JobCommandResult<T>> => {
      if (writingRef.current) {
        return { ok: false, error: "Another job action is still running." };
      }
      writingRef.current = true;
      setBusy(true);
      setPendingAction(action);
      setFeedback(EMPTY_FEEDBACK);
      try {
        const result = await work();
        if (result.ok) {
          const text = successMessage ? successMessage(result.value) : "";
          setFeedback({ text, failed: false });
        } else {
          setFeedback({ text: result.error, failed: true });
        }
        return result;
      } finally {
        writingRef.current = false;
        setBusy(false);
        setPendingAction(null);
      }
    },
    [],
  );

  const runJob = useCallback(
    (loopId: string, jobName: string) =>
      runMutation(
        { kind: "run", targetId: loopId },
        () => runJobNow(backend, loopId, jobName, ui),
        () => `Run requested for ${jobName}.`,
      ),
    [backend, ui, runMutation],
  );

  const toggleJobEnabled = useCallback(
    (loopId: string, enabled: boolean, jobName: string) =>
      runMutation(
        { kind: "toggle", targetId: loopId },
        () => setJobEnabled(backend, loopId, enabled, jobName, ui),
        () => (enabled ? `“${jobName}” resumed.` : `“${jobName}” paused.`),
      ),
    [backend, ui, runMutation],
  );

  const removeJob = useCallback(
    (loopId: string, jobName: string) =>
      runMutation(
        { kind: "delete", targetId: loopId },
        async () => {
          const result = await deleteJob(backend, loopId, jobName, ui);
          if (result.ok) {
            setSelectedJobId((prev) => (prev === loopId ? null : prev));
          }
          return result;
        },
        () => `Deleted ${jobName}.`,
      ),
    [backend, ui, runMutation],
  );

  const adoptJob = useCallback(
    (args: Readonly<{ loopId: string; title: string; ownerId?: string | null }>) =>
      runMutation(
        { kind: "adopt", targetId: args.loopId },
        async () => {
          const result = await adoptMachineJob(
            backend,
            { ...args, projectId },
            ui,
          );
          if (result.ok && result.value.id) {
            setSelectedJobId(result.value.id);
          }
          return result;
        },
        () => `Adopted ${args.title} into Nexus.`,
      ),
    [backend, projectId, ui, runMutation],
  );

  const saveJob = useCallback(
    (args: Readonly<{ draft: LoopDraft; loopId?: string }>) =>
      runMutation(
        { kind: "save", targetId: args.loopId ?? "__new__" },
        () => saveJobDraft(backend, args, ui),
        () => (args.loopId ? "Saved changes." : "Job created."),
      ),
    [backend, ui, runMutation],
  );

  const changeIdentity = useCallback(
    (
      name: string,
      action: "revoke" | "restore",
      expected?: IdentityMutationExpected,
    ) =>
      runMutation(
        { kind: "identity", targetId: name },
        () => setScriptIdentityState(backend, name, action, ui, expected),
        () => (action === "revoke" ? `Revoked ${name}.` : `Restored ${name}.`),
      ),
    [backend, ui, runMutation],
  );

  const state: JobsPageState = useMemo(
    () => ({
      status: jobsFact.status,
      error: jobsFact.error,
      observedAt: jobsFact.observedAt,
      category,
      viewMode,
      projectFilter,
      searchQuery,
      selectedJobId: activeJobId,
      historyStatus: historyFact.status,
      historyEntries: historyFact.entries,
      historyObservedAt: historyFact.observedAt,
      identitiesStatus: identitiesFact.status,
      canMutateIdentities,
      identitySourceKey: identityScope.sourceKey,
      identityScope,
      busy,
      pendingAction,
      feedback,
      model,
    }),
    [
      jobsFact.status,
      jobsFact.error,
      jobsFact.observedAt,
      category,
      viewMode,
      projectFilter,
      searchQuery,
      activeJobId,
      historyFact.status,
      historyFact.entries,
      historyFact.observedAt,
      identitiesFact.status,
      canMutateIdentities,
      identityScope,
      busy,
      pendingAction,
      feedback,
      model,
    ],
  );

  const commands: JobsPageCommands = useMemo(
    () => ({
      setCategory,
      setViewMode,
      setProjectFilter,
      setSearchQuery,
      selectJob: setSelectedJobId,
      expandGroup,
      jumpToListGroup,
      clearFeedback,
      retryLoad: jobsFact.retry,
      refreshHistory: historyFact.refresh,
      runJob,
      toggleJobEnabled,
      removeJob,
      adoptJob,
      saveJob,
      changeIdentity,
    }),
    [
      setCategory,
      expandGroup,
      jumpToListGroup,
      clearFeedback,
      jobsFact.retry,
      historyFact.refresh,
      runJob,
      toggleJobEnabled,
      removeJob,
      adoptJob,
      saveJob,
      changeIdentity,
    ],
  );

  return { state, commands };
}
