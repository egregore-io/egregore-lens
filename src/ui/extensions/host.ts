import { lazy } from "react";
export { readSeatedSurfaces, useSeatedSurfaces, type SeatedSurface } from "@/plugin/registerManifestPlugins";
export { opensWrittenTarget, openWrittenTarget } from "@/ui/features/references/chips/openWrittenTarget";
import { phoneStorage, subscribePhoneCacheReset } from "@/lib/phoneCache";
import "@/stores/extensions/extensionPaneContributions";
export {
  getActiveProfile,
  getMessages,
  getProject,
  ensureProjectConciergeSession,
  addProjectPlanComment,
  updateProject,
  saveProjectAsset,
  readProjectAsset,
  clearProjectAsset,
  projectStatusDigest,
  listProjectActivity,
  projectGitChanges,
  getProjectPlanComments,
  indexProjectDocs,
  listActionItems,
  listProjectDocs,
  listProjects,
  currentProjects,
  // Instance-bound projects reader (C37 Projects view); listProjects stays as is.
  useProjectsListReader,
  // Instance-bound open-decisions reader (C35 Needs you panel).
  useOpenDecisionsReader,
  // Instance-bound decision writer (C43 answer and reopen) and decided reader.
  useDecisionWriter,
  onTurnComplete,
  openProjectWorkspaceFolder,
  promoteProjectDoc,
  readWorkspaceFile,
  readWorkspaceTree,
  readProjectDoc,
  writeProjectDoc,
  saveAgent,
  saveProfileBundle,
  sendMessage,
  newSession,
  supportsAgentExecution,
  readProjectDashboardLayout,
  requestProjectsHomeRefresh,
  replyProjectPlanComment,
  resolveProjectPlanComment,
  writeProjectDashboardLayout,
  createActionItem,
  currentActionItemsDoor,
  currentActionItemsVisit,
  updateActionItem,
  deleteActionItem,
  checkActionItemDuplicates,
  archiveActionItem,
  restoreActionItem,
  listArchivedActionItems,
  runActionDedupeSweep,
  getActionDedupeSweepSchedule,
  setActionDedupeSweepSchedule,
  listActionItemAssociations,
  addActionItemDocument,
  removeActionItemDocument,
  readActionItemDocumentImage,
  addActionItemLink,
  updateActionItemLink,
  removeActionItemLink,
  type ActionItemAssociationsResult,
  type ActionItemDocument,
  type ActionItemDocumentImageResult,
  type ActionItemDocumentKind,
  type ActionItemLink,
  type ActionItemLinkKind,
  listActionItemUpdates,
  addActionItemUpdate,
  type ActionItemAutoUpdateKind,
  type ActionItemLatestUpdate,
  type ActionItemManualUpdateKind,
  type ActionItemUpdate,
  type ActionItemUpdateAddInput,
  type ActionItemUpdateKind,
  type ActionItemUpdateSource,
  type ActionItemUpdatesListResult,
  type PersistedActionItem,
  type ProjectActivityEntry,
  type ProjectActivityListInput,
  type ProjectActivityListResult,
  type ProjectDashboardLayoutResult,
  type ProjectAssetData,
  type ProjectAssetSlot,
  type ProjectDetail,
  type SaveProjectAssetResult,
  type ProjectDoc,
  type ProjectDocIndexResult,
  type ProjectDocsListResult,
  type ProjectDocSummary,
  type ProjectGitChange,
  type ProjectGitChangesResult,
  type ProjectMeta,
  type OpenDecisionsReader,
  type ProjectsListReader,
  type ProjectResource,
  type ProjectStatusDigestResult,
  type ProjectPlanComment,
  type ProjectPlanCommentAuthor,
  type ProjectPlanCommentReply,
  type ProjectPlanCommentsResult,
  type RestoredMessage,
  type TurnCompletePayload,
  type WorkspaceTreeResult,
} from "@/stores/extensions/extensionRuntime";
export {
  listProjectDashboardWidgets,
  useOpenExtensionSurface,
  useOpenTiledExtensionSurface,
} from "@/stores/extensions/extensionStore";
// The navigation door (L2): extensions route main-region opens through
// navigation.to/record/reconcile — this is the sanctioned seam, exposed here
// so extension UI never imports @/stores directly.
export { useNavigation, useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
// Generic extension sub-view (C-005): a surface's own view state in Back/Forward.
export {
  extensionSubViewFor,
  hasExtensionSubView,
  registerExtensionSubView,
  requestExtensionSubView,
  subscribeExtensionSubViewRequests,
  takeExtensionSubViewRequest,
  type ExtensionSubView,
} from "@/stores/workbench/navigation/extensionSubView";
export type { ViewRef } from "@/stores/workbench/navigation/viewRef";
export { isSlotStateAllowed, useLayoutPortOptional } from "@/stores/workbench/layout";
// The real workbench for extension integration tests (engine, layout store and
// its port, the reference cache reset), so a test stays behind this boundary too.
export { WorkbenchEngineProvider } from "@/stores/workbench/engine";
export { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
export { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
// The centralized modal overlay host seam (L7 / Step 6): extensions
// register and open modals through OverlayHost via host.ts so extension UI
// never imports @/stores directly or creates rogue document.body portals.
export {
  closeOverlay,
  closeOverlayKind,
  getOverlayIdByKind,
  isOverlayHostMounted,
  isOverlayKindOpen,
  openOverlay,
  registerOverlayHostMount,
  subscribeOverlayHostMount,
  suppressOverlayFocusRestore,
  type CloseOverlayOptions,
  type OpenOverlayOptions,
} from "@/stores/workbench/overlays/overlayStore";
export {
  getOverlay,
  registerOverlay,
  type OverlayBandMeta,
  type OverlayComponent,
  type OverlayDismissal,
  type OverlayRenderProps,
} from "@/ui/workbench/overlays/overlayRegistry";
export { isTopModalLayer } from "@/ui/workbench/overlays/escapeCoordinator";
// Board columns (C37 "Columns"): what a ticket's column means (its kind), for every surface that counts or groups tickets.
export {
  ACTION_COLUMN_COLOURS,
  ACTION_COLUMN_KIND_LABEL,
  ACTION_COLUMN_KINDS,
  actionColumnOf,
  columnsFor as actionColumnsFor,
  countedActionItems,
  // The one counting rule (story 4): a column out of metrics and Ideas never count.
  countsInMetrics,
  type MetricsItem,
  builtInColumns as builtInActionColumns,
  firstColumnOfKind as firstActionColumnOfKind,
  isDone as isActionItemDone,
  isDropped as isActionItemDropped,
  isOpen as isActionItemOpen,
  itemKind as actionItemKind,
  useActionColumns,
  useActionColumnsRevision,
  useActionColumnScopes,
  columnsState as actionColumnsState,
  knownItemKind as knownActionItemKind,
  refreshActionColumns,
  actionColumnsVisit,
  BoardGestureRefused,
  NO_DONE_COLUMN,
  boardIntentCurrent,
  captureBoardIntent,
  dispatchBoardGesture,
  doneColumnOf,
  reportBoardGesture,
  type BoardIntent,
  __actionColumnsTest,
  type ActionColumn,
  type ActionColumnKind,
  type ActionColumnsAdmin,
  type ActionColumnsResult,
} from "@/stores/actionColumns";
export { fireUserAction, surfaceUserActionError } from "@/stores/userActions";
export { registerAgentHealthSource, useAgentHealthAlerts, useWaitingAgentRequests } from "@/stores/attention";
import "@/ui/features/attention/waitingAgentRequests.css";
export {
  AgentHealthGroup, NeedsYouGroupHeading, WaitingAgentAnswer, WaitingAgentGroup, waitingRequestLabel,
} from "@/ui/features/attention";
export { useDraftRecovery, forgetDraft } from "@/ui/features/chat/composer/draftRecovery";
export {
  useHeldControlPressGuard,
  WaitingControlRequest,
} from "@/ui/features/chat/composer/AuxiliaryChatBar";
export {
  ASK_USER_ELEMENT_TYPE,
  askUserElementType,
  useAskUserState,
  type AskUserElementPayload,
} from "@/ui/features/chat/askUser/AskUserElement";
export type { AskUserSet } from "@/ui/features/chat/askUser/askUserModel";
export { InteractiveElementCard } from "@/ui/features/chat/interactive/InteractiveElementFrame";
export type { InteractiveElementInstance } from "@/ui/features/chat/interactive/interactiveElementRegistry";
export { ChatRowRevealContext, type ChatRowReveal } from "@/ui/features/chat/lens-copilot/revealChatRow";
export { AuthoredMarkdown, loadAuthoredMarkdown } from "@/ui/features/chat/rendering/AuthoredMarkdown";
export { AssistantMarkdown, type AssistantMarkdownComponents } from "@/ui/features/chat/rendering/xmlRenderers";
// The Markdown link that opens a local path in a Files tab (and a web link in
// the in-app browser), for a renderer that handles some links itself.
export { MarkdownPathLink } from "@/ui/features/chat/rendering/MarkdownPathLink";
// analytics usage blocks shown on the ticket and Project Statistics.
export { TicketAnalyticsLink, useTicketAnalytics } from "@/ui/features/analytics/TicketAnalyticsLink";
export { ProjectModelUsage } from "@/ui/features/analytics/ProjectModelUsage";
// the Work view (usage by ticket, role, episode, review round) is Projects analytics.
export { ProjectWorkUsage } from "@/ui/features/analytics/ProjectWorkUsage";
// A local path parsed the way MarkdownPathLink parses it, and opened in a Files tab: for a
// surface that draws its own row for a file (a ticket's Documents) instead of the file chip.
export { parseLocalFileLink } from "@/ui/features/chat/rendering/localFileLink";
export { formatHarnessLabel, HarnessIcon } from "@/ui/features/references/chips/HarnessIcon";
export { AttachmentTray } from "@/ui/features/chat/attachments/AttachmentTray";
export { revokeAttachmentPreview, SUPPORTED_ATTACHMENT_TOOLTIP, useImageAttachment } from "@/ui/features/chat/attachments/useImageAttachment";
export { ComposerDraft } from "@/ui/features/chat/composer/ComposerDraft";
export { ChatMessageItem } from "@/ui/features/chat/rows/ChatMessageItem";
export { PeekMessageBody } from "@/ui/features/references/chips/PeekMessageBody";
export { peekPreviewSnippet } from "@/ui/features/references/chips/peekMessageContent";
export { openFileInApp } from "@/ui/features/references/chips/kindChips";
export async function goToSource(
  ...args: Parameters<typeof import("@/ui/features/references/chips/referenceSource").goToSource>
): Promise<boolean> {
  const mod = await import("@/ui/features/references/chips/referenceSource");
  return mod.goToSource(...args);
}
// References in text, recognised and resolved in one place (one registry of kinds;
// tickets and paths built in), and the clickable forms every surface uses.
export {
  referenceFor,
  referenceFromHref,
  referenceMark,
  type Reference,
} from "@/ui/features/references/references";
export { mentionedTickets } from "@/ui/features/references/mentionedTickets";
export type { TicketReader } from "@/ui/workbench/protocol/ticketReader";
export { AgentLaneOpened } from "@/ui/features/references/ReferenceScope";
export { ProjectReferenceScope, ReferenceAnchor, ReferenceLink, ReferenceScope, ReferenceText } from "@/ui/features/references/ReferenceLink";
export { useProjectReferenceScope } from "@/ui/features/references/useProjectReferenceScope";
// Every chip that names a ticket, decision, file, agent or channel peeks on hover.
export { openReferenceOverlay } from "@/ui/features/references/chips/referenceOverlay";
export {
  DecisionChip,
  FileChip,
  PeekFor,
  PersonChip,
  TicketChip,
} from "@/ui/features/references/chips/kindChips";
// Open a ticket from anywhere the way the board does (registered by the Action Board).
export { openTicketAnywhere, registerTicketOpener, type TicketOpenTarget } from "@/plugin/ticketOpenDoor";
export { registerWorkspaceTicketsView } from "@/plugin/workspaceTicketsDoor";
// Open a task (T-24) in a right-panel tab of its own.
export { useOpenTaskTab, useOpenTaskTabOptional, useOpenTaskTabReplacing } from "@/plugin/taskDiscussionSideOpen";
// Actionables: everything waiting on the person for a project, one source for
// the Overview, the inbox and a header mark.
export {
  PERSON_ASSIGNEES,
  entryAsksPerson,
  installWindowReviewMetadata,
  ticketBrief,
  ticketWaitsOnPerson,
  formatWaited,
  isPersonAssignee,
  projectActionables,
  type Actionable,
  type ActionableAction,
  type ActionableDecision,
  type ActionableDiscussion,
  type ActionableKind,
  type ActionableTarget,
  type ActionableTerminalRequest,
  type ActionableTicket,
  type ActionablesInput,
} from "@/stores/actionables/actionables";
export { FileTreePane } from "@/ui/features/explorer/FileTreePane";
// Bundled-extension door to the core comment threads panel (C40): the named
// component and its public prop/subject types only. Not a plugin grant.
// Nerve Center page comments (iteration 6, A4) use the file-reader parts from
// the same door, since a page comment is a file comment on the page's path.
export {
  CommentThreads,
  ReadOnlyCommentThreads,
  DecisionDiscussion,
  TaskDiscussionMark,
  TaskDiscussionSummaries,
  useDecisionNoteSender,
  useSubjectNoteSender,
  useDecisionOutcomeSender,
  useTaskDiscussionSummaryMap,
  useTaskDiscussionUnread,
  canSend,
  sendComment,
  resolveCommentRecipients,
  allTargetsOf,
  CommentRecipientPicker,
  DiscussionBox,
  DiscussionEntries,
  saveComment,
  useDiscussionDraft,
  useCommentMentions,
  mentionTargetsOf,
  FileChangeLog,
  FileCommentPanel,
  FileOwnerChip,
  FileOwnershipBar,
  formatOwnerDisplay,
  HUMAN_OWNER_DEFAULT,
  resolveOwnerTarget,
  useFileComments,
  useFileOwnership,
  blockForLine,
  blockPlacement,
  selectionPlacement,
  sourceLines,
  threadInBlock,
  captureIntoEmpty,
  useCommentVoice,
  CommentMic,
  useRuntimeCommentsPort,
  CommentPanelStateProvider,
  SubjectThread,
  type CommentMentionControl,
  type CommentRange,
  type CommentSubjectInput,
  type CommentThreadsProps,
  type FileCommentFocus,
  type FileCommentMark,
  type FileCommentsState,
  type FileOwnershipController,
  type SourceBlock,
} from "@/ui/features/comments";
// Bundled-extension door to comment delivery (C40 "Sending to an agent"):
// where a project's task comments can be sent, built by the extension host
// from the project's linked agents and their provider (C35). Not a plugin grant.
export { useProjectCommentDelivery } from "@/stores/extensions/commentDelivery";
export { useDocumentNoteMentions } from "@/stores/extensions/documentNoteMentions";
export {
  MentionButton,
  MentionDisplay,
  MentionField,
  MentionsContext,
  useMentionsControl,
  type MentionFieldHandle,
  type MentionFieldProps,
  type MentionKindProvider,
  type StoredMention,
} from "@/ui/features/mentions";
export { useOperatorIdentity } from "@/stores/extensions/operatorIdentity";
export { useOperatorProfile } from "@/stores/extensions/operatorProfile";
export { ReplyField as DocumentNoteField } from "@/ui/features/chat/quotes/ReplyField";
export { useProjectLinkedTargets } from "@/stores/extensions/projectLinkedTargets";
export { humanErrorMessage } from "@/lib/humanErrors";
export {
  humanAccountStatusLabel,
  humanActionOwnerLabel,
  humanAgentStatusLabel,
  humanAuditKindLabel,
  humanAuditReasonLabel,
  humanAuthRoleLabel,
  humanDecisionAskerLabel,
  humanLocalActorName,
  humanPriorityLabel,
  humanTaskTypeLabel,
  humanTrustLevelLabel,
  humanUiPartLabel,
  humanVerdictLabel,
  humanizeEnumToken,
  isGenericLocalActor,
  isOpaqueAgentId,
  isOpaqueSessionId,
  shortPathLabel,
  type DecisionAskerInput,
} from "@/lib/humanLabels";
export {
  formatActorDisplay,
  linkedTicketOwners,
  ticketOwnerDisplay,
  type TicketOwnerChoice,
  type TicketOwnerDisplay,
} from "@/lib/ticketOwnerDisplay";
export { useTicketOwnerDisplay } from "@/lib/ticketOwnerNamesCache";
export {
  MAX_TICKET_CLOSE_NOTE_CHARS,
  isTicketClosed,
  useTicketCloseAction,
  type TicketCloseOutcome,
  type TicketCloseSubject,
  type TicketLifecycleResult,
  type TicketNotificationNotice,
  type TicketOwnerResolution,
  type TicketUpdateFn,
} from "@/stores/extensions/ticketClose";
export {
  TicketCloseDialog,
  TicketCloseNoticeBanner,
  TicketClosePanel,
} from "@/ui/features/tickets/TicketCloseControls";
export {
  applyOptimisticDecision,
  applyOptimisticTicket,
  beginTicketWrite,
  clearBoardEntityStore,
  diffTicketPatch,
  ensureBoardEntityListener,
  ensureDecision,
  ensureProjectSurfaceLinks,
  ensureTicket,
  entityDoorFromRuntime,
  getConfirmedTicketByIdOrRef,
  getDecisionByIdOrRef,
  getProjectLinksVersion,
  getTicketByIdOrRef,
  hasBoardEntityDoorProvider,
  hasHydratedProjectSurfaceLinks,
  hasOptimisticTickets,
  isDecisionKnownMissing,
  isDecisionStale,
  isTicketKnownMissing,
  isTicketStale,
  mergeDecisionEntity,
  mergeTicketEntity,
  reconcileFullBoardTickets,
  registerBoardEntityDoorProvider,
  removeDecisionEntity,
  removeTicketEntity,
  subscribeDecisionEntity,
  subscribeProjectLinks,
  subscribeTicketEntity,
  syncBoardEntityVisit,
  upsertDecisionEntities,
  upsertDecisionEntity,
  upsertTicketEntities,
  upsertTicketEntity,
  useBoardDecisionEntity,
  useBoardTicketEntity,
  type BoardEntityDoor,
  type EntityReadResult,
  type OptimisticHandle,
} from "@/stores/entities/boardEntityStore";
import "@/ui/features/explorer/ExplorerSurface.css";
export { requestFleetChatWindow } from "@/ui/features/chat/fleetChatEvents";
export {
  beginMovement,
  clearMovements,
  isMovementActive,
  isPanelDragActive,
  setPanelDragActive,
  subscribeMovementActive,
  subscribePanelDragActive,
} from "@/ui/workbench/routing/panelDragSignals";
export {
  WholeScreenLeftTab,
  WholeScreenRightTab,
  canTakeWholeScreen,
  useWholeScreenActive,
  useWholeScreenLeftHosted,
  useWholeScreenRightControls,
  useWholeScreenRightHosted,
  type WholeScreenLeftTabSpec,
  type WholeScreenRightTabSpec,
} from "@/ui/workbench/wholeScreen";
export { projectIconForValue } from "@/ui/features/projects/projectRailData";
export { pickFolderPath } from "@/ui/features/projects/projectRailFolders";
export { useProjectProfileNavigation } from "@/ui/features/projects/projectProfileNavigation";
export {
  enterProjectCodingMode,
  exitProjectCodingMode,
  PROJECT_CODING_WORKBENCH_VIEW_ID,
} from "@/ui/features/projects/codingModeState";
export {
  listRegisteredExtensions,
  listRegisteredProjectDashboardWidgets,
  listRegisteredProjectIntegrations,
  registeredExtensionsRevision,
  registeredExtensionIsDisabled,
  registerBundledExtension,
  setRegisteredExtensionDisabled,
  subscribeRegisteredExtensions,
  unregisterExtension,
} from "@/stores/extensions/extensionHost";
export type {
  ExtensionAssistantMessage,
  ExtensionCapabilityRegistry,
  ExtensionChipContribution,
  ExtensionChipRegistry,
  ExtensionChipRenderProps,
  ExtensionCommandContext,
  ExtensionCommandContribution,
  ExtensionCommandRegistry,
  ExtensionDockItemContribution,
  ExtensionDockItemRegistry,
  ExtensionDockItemRenderProps,
  ExtensionHeaderControlsProps,
  ExtensionHost,
  ExtensionInstaller,
  ExtensionMeta,
  ExtensionModalContribution,
  ExtensionModalRegistry,
  ExtensionModalRenderProps,
  ExtensionPorts,
  ExtensionRailContribution,
  ExtensionRailProject,
  ExtensionRailRegistry,
  ExtensionRailRenderProps,
  ExtensionSource,
  ExtensionStatus,
  ExtensionSurfaceContribution,
  ExtensionSurfaceRegistry,
  ExtensionSurfaceRenderProps,
  ExtensionToastContribution,
  ExtensionToastRegistry,
  ExtensionViewContribution,
  ExtensionViewRegistry,
  ProjectDashboardScope,
  ProjectDashboardWidgetContribution,
  ProjectDashboardWidgetRegistry,
  ProjectDashboardWidgetRenderProps,
  ProjectIntegrationBinding,
  ProjectIntegrationActivation,
  ProjectIntegrationActivationSnapshot,
  ProjectIntegrationContribution,
  ProjectIntegrationContractId,
  ProjectIntegrationId,
  ProjectIntegrationOpenTarget,
  ProjectIntegrationRegistry,
  ProjectIntegrationRenderProps,
  RegisteredExtension,
} from "@/ports";

// Expose the scoped trigger only. Its report and data are loaded on demand.
export { CoverageDoor as ProjectCoverageDoor } from "./project-wiki/CoverageDoor";

export const CodeMirrorViewer = lazy(
  () => import("@/ui/features/editor/CodeMirrorViewer"),
);

export { readWholeTicket, useWholeTicket } from "@/stores/extensions/wholeTicket";

const EXTENSION_STORAGE_PREFIX = "lens:extension";

export type ExtensionStorage = ReturnType<typeof createExtensionStorage>;

/**
 * Ask the desktop shell to commit localStorage to disk now: a write is
 * otherwise committed seconds later and a quick quit loses it. For a choice
 * the person expects back after a restart. Never throws; a no-op outside the
 * desktop shell.
 */
export function flushExtensionStorage(): void {
  if (typeof window === "undefined") return;
  try {
    void window.lensElectron?.flushStorage?.()?.catch(() => undefined);
  } catch {
    // Not flushed: the browser still commits it later.
  }
}

export function createExtensionStorage(namespace: string, options?: { phoneScoped: boolean }) {
  // Select by transport, not persistence availability. A private/expired
  // phone session must never fall through to plaintext or another owner.
  const phoneScoped = !!options?.phoneScoped && typeof document !== "undefined" &&
    document.documentElement.hasAttribute("data-lens-mobile");
  const storage = () => phoneScoped ? phoneStorage : window.localStorage;
  const storageKey = (key: string) =>
    `${EXTENSION_STORAGE_PREFIX}:${namespace}:${key}`;
  const eventName = (key: string) => `${storageKey(key)}:changed`;

  return {
    phoneScoped,
    onPhoneReset: phoneScoped ? subscribePhoneCacheReset : undefined,
    readJson<T>(key: string, fallback: T): T {
      if (typeof window === "undefined") return fallback;
      try {
        const raw = storage().getItem(storageKey(key));
        if (!raw) return fallback;
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    },
    readText(key: string): string | null {
      if (typeof window === "undefined") return null;
      return storage().getItem(storageKey(key));
    },
    remove(key: string): void {
      if (typeof window === "undefined") return;
      storage().removeItem(storageKey(key));
      window.dispatchEvent(new CustomEvent(eventName(key), { detail: null }));
    },
    subscribe(key: string, refresh: () => void): () => void {
      if (typeof window === "undefined") return () => {};
      const event = eventName(key);
      window.addEventListener(event, refresh);
      if (!phoneScoped) window.addEventListener("storage", refresh);
      const forget = phoneScoped ? subscribePhoneCacheReset(refresh) : undefined;
      return () => {
        window.removeEventListener(event, refresh);
        if (!phoneScoped) window.removeEventListener("storage", refresh);
        forget?.();
      };
    },
    writeJson(key: string, value: unknown): void {
      if (typeof window === "undefined") return;
      storage().setItem(storageKey(key), JSON.stringify(value));
      window.dispatchEvent(new CustomEvent(eventName(key), { detail: value }));
    },
    writeText(key: string, value: string): void {
      if (typeof window === "undefined") return;
      storage().setItem(storageKey(key), value);
      window.dispatchEvent(new CustomEvent(eventName(key), { detail: value }));
    },
  };
}

// C40: the same compact discussion and scoped draft lifetime used by peeks.
export { InlineSubjectDiscussion } from "@/ui/features/references/chips/PeekDiscussion";
export { PeekReplyProvider as SubjectDiscussionProvider } from "@/ui/features/references/chips/peekReplyDraft";

export {
  SubagentListPopover,
  dedupeMachineSubagents,
  formatSubagentElapsed,
  formatSubagentsRunningLabel,
  liveSubagentsOf,
  normalizeNexusSubagents,
  type RunningSubagentItem,
  type SubagentParentSource,
} from "@/ui/features/subagents";

// Roles tab: the one shared role list, this project's role setup, the
// role-switch seat the agent runtime fills, and the project skill files.
export {
  addJobRole,
  addProjectJobRole,
  deleteJobRole,
  deleteProjectJobRole,
  hydrateProjectJobRoles,
  isProjectRetiredJobRoleId,
  readJobRoles,
  readProjectJobRoles,
  readProjectRetiredJobRoleIds,
  readProjectRetiredJobRoles,
  resetJobRoles,
  resetJobRolesStoreForTest,
  resetProjectJobRoles,
  resolveJobRole,
  resolveProjectJobRole,
  restoreJobRole,
  restoreProjectJobRole,
  updateJobRole,
  updateProjectJobRole,
  useJobRoles,
  useProjectJobRoles,
  type JobRoleDefinition,
  type ResolvedJobRole,
} from "@/stores/workbench/appChrome/jobRolesSettings";
export {
  BASE_SKILL,
  addBaseSkill,
  addRoleJob,
  addRoleSkill,
  bootLine,
  clearProjectMemberRoleEntry,
  createRoleJob,
  diffHunks,
  jobInfo,
  lineDiff,
  planRoleSwitch,
  readProjectRoles,
  removeBaseSkill,
  hydrateProjectRoles,
  readGlobalRoleDefaultsCache,
  removeRoleHubGrant,
  removeRoleJob,
  removeRoleMcpServer,
  removeRoleSkill,
  resetProjectRolesStoreForTest,
  resolveEffectiveProjectMemberRole,
  roleSetup,
  roleSkillFile,
  setProjectMemberRole,
  setRoleHubGrant,
  skillWarningWrite,
  setRoleJobRun,
  setRoleMcpServer,
  skillsLoadedFor,
  switchAgentRole,
  syncProjectMemberRoles,
  useProjectRoles,
  useRoleAgentDriver,
  type EffectiveProjectMemberRole,
  type ProjectJobRow,
  type ProjectRoleSetup,
  type ProjectRolesState,
  type RoleAgentAccessSummaryResult,
  type RoleAgentConfigLibraryResult,
  type RoleAgentConfigReadResult,
  type RoleAgentConfigScope,
  type RoleAgentConfigSetScopeInput,
  type RoleAgentDriver,
  type RoleAgentRef,
  type RoleAgentToolRequirement,
  type RoleAgentToolRequirementSource,
  type RoleAgentToolRequirementsResult,
  type RoleInstructionsSource,
  type RoleJob,
  type RoleJobKind,
  type RoleJobRun,
  type RoleMcpGrantEffectiveProvider,
  type RoleMcpGrantEffectiveResult,
  type RoleMcpGrantEffectiveTool,
  type RoleMcpGrantEntry,
  type RoleMcpServerEntry,
  type RoleMcpServerSpec,
  type RoleMemberAccountSummary,
  type RoleMemberInstructionsMeta,
  type RoleMemberInstructionsVersion,
  type RoleSkillEntry,
  type RoleSkillWarning,
  type RoleSwitchLocalCommit,
} from "@/stores/roles";
// Skill files & global team-rules reach extensions through the Projects runtime port.
export {
  MAX_PEEK_ACTIONS,
  MAX_PEEK_ROWS,
  MAX_PEEK_SECTIONS,
  PEEK_PROTOCOL_VERSION,
  PeekRegistrationError,
  listPeekOwners,
  peekOwnerKey,
  peekRegistryRevision,
  registerBuiltinPeekOwner,
  registerPeekAssetKeys,
  registerPeekThemeResolver,
  resolvePeekOwner,
  resolvePeekOwnerForReferenceKind,
  resolvePeekProjectThemeTab,
  resolvePeekThemeAttributes,
  subscribePeekRegistry,
  unregisterPluginPeeks,
  validatePeekView,
  type PeekBodyProps,
  type PeekDeclaration,
  type PeekField,
  type PeekFieldValue,
  type PeekIconKey,
  type PeekListRow,
  type PeekMode,
  type PeekOwner,
  type PeekPriorityKey,
  type PeekProtocolAction,
  type PeekProtocolTarget,
  type PeekProvider,
  type PeekSection,
  type PeekStatusKey,
  type PeekStreamRow,
  type PeekThemeSpec,
  type PeekView,
  type PeekVisit,
  type RegisteredPeekEntry,
  type ValidatedPeekView,
} from "@/ui/features/references/peekProtocol";
export {
  scopedPeekDraftKey,
  getAgentPeekDraft,
  hasAgentPeekDraft,
  setAgentPeekDraft,
  clearAgentPeekDraft,
  subscribeAgentPeekDraft,
  type ScopedPeekDraftScope,
  type ScopedPeekDraftTarget,
} from "@/ui/features/references/chips/agentPeekDrafts";
export {
  readTeamRulesFile,
  saveTeamRulesFile,
  readTeamBriefFile,
  saveTeamBriefFile,
  readProjectSkillFile,
  readProjectSkillFileVersion,
  readProjectRolePolicy,
  saveProjectRolePolicy,
  readTeamRoles,
  saveTeamRoles,
  resetTeamRoleToLibrary,
  takeOutTeamRole,
  putBackTeamRole,
  listJiraProjectLinks,
  saveProjectSkillFile,
} from "@/stores/extensions/extensionRuntime";
export type { ProjectSkillFile, TeamRulesFile } from "@/runtime/types/projects";
export type {
  BaseSkillsDelta,
  KnownRoleIdentity,
  LocalRoleDefinition,
  ProjectRolePolicy,
  ResolvedTeamRole,
  TakenOutRole,
  TeamRoleDelta,
  TeamRolesDocument,
  TeamRolesSaveInput,
} from "@/runtime/implementations/projectSkillFiles";

// Iteration 6 Nerve Center pages: search inside a project's pages,
// sections, templates, create a page, Mark read and decision backlinks. A
// refused call throws ProjectPageRefusedError (code + plain message).
export {
  addProjectSection,
  createProjectPage,
  listProjectPageReads,
  listProjectPageTemplates,
  readProjectKnowledge, reviewProjectKnowledge,
  readProjectPageCoverage,
  readProjectPageReview,
  approveProjectPage,
  markProjectPageRead,
  resolveProjectCommits,
  readProjectCommit,
  readProjectPageHistory,
  readProjectPageDiff,
  readProjectStatistics,
  readProjectPageInventory,
  enrollProjectPages,
  readProjectPageState,
  readProjectGitStatus,
  capturePendingProjectPages,
  finishPartialProjectPage,
  reviewProjectPageTemplate,
  usePageRulingsReader,
  readProjectDecisionBacklinks,
  readProjectSections,
  searchProjectDocs,
  updateProjectSection,
} from "@/stores/extensions/extensionRuntime";
export {
  PROJECT_PAGE_REFUSALS,
  ProjectPageRefusedError,
  projectPageReadState,
  projectPageRefusalOf,
  type ProjectPageRefusalCode,
} from "@/runtime/projectPages";
export type {
  ProjectDecisionBacklink,
  ProjectKnowledgeArgs, ProjectKnowledgeReviewArgs, KnowledgeLink, ProjectKnowledgeResult,
  CoverageAudience, CoverageState, CoverageScope, CoverageRow, CoverageEvidence, GuideRecord, ProjectCoverageRequest, ProjectCoverage,
  ProjectCommit,
  ProjectCommitPreview,
  ProjectPageRevision,
  ProjectPageReview,
  ProjectPageKey,
  ProjectHistoryEntry,
  ProjectPageHistory,
  ProjectPageDiff,
  ProjectStatisticsSnapshot,
  ProjectPageInventory,
  ProjectPageEnrollment,
  ProjectDecisionBacklinksResult,
  ProjectPassage,
  ProjectDocsSearchHit,
  ProjectDocsSearchResult,
  ProjectPageCreateInput,
  ProjectPageCreateResult,
  ProjectPageMarkReadResult,
  ProjectPageRead,
  ProjectPageReadsResult,
  ProjectPageTemplate,
  ProjectPageTemplatesResult,
  ProjectSection,
  ProjectSectionAddInput,
  ProjectSectionsResult,
  ProjectSectionUpdateInput,
} from "@/runtime/types/projects";
export { registerSettingsContribution } from "@/ui/features/app-pages/settings/settingsContribution";
export {
  formatSettingsLink,
  openSettingsLink,
  parseSettingsLink,
  type SettingsTarget,
} from "@/ui/features/app-pages/settings/settingsLinks";
export {
  evictProjectActivityCache,
  evictProjectDetailCache,
  evictProjectManagerCache,
  evictProjectsListCache,
  evictProjectStatusDigestCache,
  getCachedProjectActivity,
  getCachedProjectDetail,
  getCachedProjectManager,
  getCachedProjectsList,
  getCachedProjectStatusDigest,
  readProjectActivityCached,
  readProjectDetailCached,
  followedProjectDetail,
  followProjectDetail,
  readProjectManagerCached,
  readProjectsListCached,
  readProjectStatusDigestCached,
  resetProjectReadCacheForTests,
  seedProjectActivityCache,
  seedProjectDetailCache,
  seedProjectManagerCache,
  seedProjectsListCache,
  seedProjectStatusDigestCache,
} from "@/stores/projects/projectReadCache";
export { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
export {
  PhoneNotificationOptIn,
  usePhoneNeedsYouPush,
} from "@/ui/features/notifications/phoneWebPush";
export type {
  NeedsYouAskUserSet,
  NeedsYouCounts,
  NeedsYouItem,
  NeedsYouListResult,
  NeedsYouResolveInput,
  NeedsYouResolveResult,
} from "@/runtime/types/projects";
// The one notice lane, for an outcome that outlives the view it began in.
export { toast } from "@/stores/toasts";
export { useWorkspaceSectionCount } from "@/plugin/workspaceSectionDoor";
export { useNeedsYouQueue } from "./projects-dashboard/useNeedsYouQueue";
export { projectsDashboardViewRef } from "./projects-dashboard/projectsDashboardNavigation";
export { ProjectThemeScope, useProjectTheme } from "./projects-dashboard/ProjectThemeScope";
