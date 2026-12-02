import type { UsageTransport } from "./types/usage";
import type { UnlistenFn } from "@tauri-apps/api/event";
import type { NativeSurfaceStateTransfer } from "@/ui/workbench/contracts/nativeSurfaceState";
import type * as Ipc from "./implementations/tauriCommands";
import type * as Domain from "./implementations/tauriDomains";
import type * as ArtifactServer from "./transports/electronArtifactServer";
import type {
  ChatPaneBinding,
  SurfaceAssociation,
} from "@/ui/workbench/protocol";

export type LensRuntimeKind =
  | "tauri-python"
  | "electron-python"
  | "remote"
  | "headless"
  | "replay"
  | "test";

export interface LensRuntimeInfo {
  kind: LensRuntimeKind;
  appVersion?: string;
  backendVersion?: string;
  egregoreVersion?: string;
}

export interface LensRuntimeCapabilities {
  supportsBackendBridge: boolean;
  supportsAgentExecution: boolean;
  supportsSessionPersistence: boolean;
  supportsScaffoldInvocation: boolean;
  supportsShellScaffold: boolean;
  supportsWorkspaceFiles: boolean;
  supportsExternalEditor: boolean;
  supportsFloatingWindows: boolean;
  supportsNativePaneWindows: boolean;
  supportsNativeWindowControls: boolean;
  supportsFolderPicker: boolean;
  supportsDisplayShapeIndex: boolean;
  supportsMcpServer: boolean;
  supportsRuntimeLogs: boolean;
}

export type LensNativeWindowCommand = "minimize" | "maximize" | "close";

export type LensNativePaneWindowInput = {
  paneId: string;
  /** Transient validated instance-state handoff; never persisted in layout. */
  surfaceState?: NativeSurfaceStateTransfer;
  title?: string;
  /** Window size (px) — the detaching surface's on-screen w x h, so the native
   *  window opens the same size the surface had. Omitted → platform default. */
  bounds?: { width: number; height: number };
  /** Session the detached surface should bind to (so a detached chat shows the
   *  same conversation, not the active/default one). Threaded into the window
   *  URL as `&session=<id>`. */
  sessionId?: string;
  /** Resolver-owned chat pane identity threaded as `&chatBinding=<json>`. */
  chatBinding?: ChatPaneBinding;
  /** Surface params (e.g. tool-detail's target) threaded as `&params=<json>`. */
  params?: Record<string, unknown>;
  /** The detached surface's associations — notably its `{type:"scaffold",
   *  scaffoldKey, sessionId}` link — threaded as `&assoc=<json>` so the window's
   *  scaffold state store re-subscribes to the SAME data. Without this a
   *  detached file_manager / shell / notes surface carries no scaffold key and
   *  renders empty. */
  associations?: readonly SurfaceAssociation[];
};

export interface LensAgentsRuntime {
  list: typeof Domain.listAgents;
  get: typeof Domain.getAgent;
  save: typeof Domain.saveAgent;
  delete: typeof Domain.deleteAgent;
  resolve: typeof Domain.resolveAgent;
  getSettings: typeof Domain.getAgentSettings;
  updateSettings: typeof Domain.updateAgentSettings;
}

export interface LensChatRuntime {
  initAgent: typeof Ipc.initAgent;
  sendMessage: typeof Ipc.sendMessage;
  continueSession: typeof Ipc.continueSession;
  stopSend: typeof Ipc.stopSend;
  respondControl: typeof Ipc.respondControl;
  injectMessage: typeof Ipc.injectMessage;
  getMessages: typeof Ipc.getMessages;
  getContext: typeof Ipc.getContext;
  getContextExplorerSnapshot: typeof Ipc.getContextExplorerSnapshot;
}

export interface LensSessionsRuntime {
  list: typeof Domain.listSessions;
  getDetails: typeof Domain.getSessionDetails;
  save: typeof Domain.saveSession;
  load: typeof Domain.loadSession;
  clearCurrent: typeof Domain.clearCurrentSession;
  create: typeof Domain.newSession;
  reserveBranch: typeof Domain.reserveBranchSession;
  rename: typeof Domain.renameSession;
  generateTitle: typeof Domain.generateSessionTitle;
  archive: typeof Domain.archiveSession;
  delete: typeof Domain.deleteSession;
  listRewindSnapshots: typeof Ipc.listRewindSnapshots;
  resolveRewindTargetForMessage: typeof Ipc.resolveRewindTargetForMessage;
  rewind: typeof Ipc.rewindSession;
  appendEvent: typeof Ipc.appendSessionEvent;
  listEvents: typeof Ipc.listSessionEvents;
  listToolTimelineEvents: typeof Ipc.listSessionToolTimelineEvents;
  getPactStream: typeof Ipc.getPactStream;
  getUiHydration: typeof Ipc.getSessionUiHydration;
  upsertUiState: typeof Ipc.upsertSessionUiState;
  upsertSurfaceState: typeof Ipc.upsertSessionSurfaceState;
  upsertUiRow: typeof Ipc.upsertSessionUiRow;
  replaceUiRows: typeof Ipc.replaceSessionUiRows;
  listFileVersions: typeof Ipc.listFileVersions;
  readFileVersion: typeof Ipc.readFileVersion;
  prepareFileRestore: typeof Ipc.prepareFileRestore;
  applyFileRestore: typeof Ipc.applyFileRestore;
}

export interface LensThemesRuntime {
  list: typeof Domain.listThemes;
  readThemeCss: typeof Domain.readThemeCss;
  readSnippetCss: typeof Domain.readSnippetCss;
  openFolder: typeof Domain.openThemesFolder;
}

export interface LensProjectsRuntime {
  list: typeof Domain.listProjects;
  create: typeof Domain.createProject;
  get: typeof Domain.getProject;
  update: typeof Domain.updateProject;
  listDocs: typeof Domain.listProjectDocs;
  readDoc: typeof Domain.readProjectDoc;
  writeDoc: typeof Domain.writeProjectDoc;
  promoteDoc: typeof Domain.promoteProjectDoc;
  indexDocs: typeof Domain.indexProjectDocs;
  readDashboardLayout: typeof Domain.readProjectDashboardLayout;
  writeDashboardLayout: typeof Domain.writeProjectDashboardLayout;
  openWorkspaceFolder: typeof Domain.openProjectWorkspaceFolder;
  gitChanges: typeof Domain.projectGitChanges;
  statusDigest: typeof Domain.projectStatusDigest;
  ensureConciergeSession: typeof Domain.ensureProjectConciergeSession;
  getComments: typeof Domain.getProjectPlanComments;
  addComment: typeof Domain.addProjectPlanComment;
  replyComment: typeof Domain.replyProjectPlanComment;
  resolveComment: typeof Domain.resolveProjectPlanComment;
  addResource: typeof Domain.addProjectResource;
  /** Link a local directory (C44): host-validated, repo or folder decided by the host. */
  linkFolder: typeof Domain.linkProjectFolder;
  /** A linked repo's branches and worktrees (C44): read-only git on the host. */
  repoBranches: typeof Domain.projectRepoBranches;
  /** Assign or clear a linked agent on a linked repo or folder (C44). */
  setWorkspaceOwner: typeof Domain.setProjectWorkspaceOwner;
  updateResource: typeof Domain.updateProjectResource;
  removeResource: typeof Domain.removeProjectResource;
  addRuntimeLink: typeof Domain.addProjectRuntimeLink;
  removeRuntimeLink: typeof Domain.removeProjectRuntimeLink;
  addScopedRuntimeLink: typeof Domain.addScopedProjectRuntimeLink;
  removeScopedRuntimeLink: typeof Domain.removeScopedProjectRuntimeLink;
  /** Project manager designation (C41): trusted Projects host only. */
  getManager: typeof Domain.getProjectManager;
  initialiseManager: typeof Domain.initialiseProjectManager;
  setManager: typeof Domain.setProjectManager;
  clearManager: typeof Domain.clearProjectManager;
  resetManagerToAuto: typeof Domain.resetProjectManagerToAuto;
  setSessionProject: typeof Domain.setSessionProject;
  lookupRef: typeof Domain.lookupRef;
  listActivity?: typeof Domain.listProjectActivity;
}

export interface LensActionItemsRuntime {
  list: typeof Domain.listActionItems;
  create: typeof Domain.createActionItem;
  update: typeof Domain.updateActionItem;
  delete: typeof Domain.deleteActionItem;
  listAssociations: typeof Domain.listActionItemAssociations;
  addDocument: typeof Domain.addActionItemDocument;
  removeDocument: typeof Domain.removeActionItemDocument;
  readDocumentImage: typeof Domain.readActionItemDocumentImage;
  addLink: typeof Domain.addActionItemLink;
  updateLink: typeof Domain.updateActionItemLink;
  removeLink: typeof Domain.removeActionItemLink;
  listUpdates?: typeof Domain.listActionItemUpdates;
  addUpdate?: typeof Domain.addActionItemUpdate;
  listTracks: typeof Domain.listActionTracks;
  createTrack: typeof Domain.createActionTrack;
  updateTrack: typeof Domain.updateActionTrack;
  reorderTracks: typeof Domain.reorderActionTracks;
  deleteTrack: typeof Domain.deleteActionTrack;
  /** Columns (C37 "Columns"): the board's own administration door. */
  listColumns: typeof Domain.listActionColumns;
  createColumn: typeof Domain.createActionColumn;
  updateColumn: typeof Domain.updateActionColumn;
  reorderColumns: typeof Domain.reorderActionColumns;
  deleteColumn: typeof Domain.deleteActionColumn;
  setColumnFallback: typeof Domain.setActionColumnFallback;
  /** Decisions (C43): insert-only create, revision-checked transitions, bounded pages. */
  listDecisions: typeof Domain.listActionDecisions;
  createDecision: typeof Domain.createActionDecision;
  updateDecisionMetadata: typeof Domain.updateActionDecisionMetadata;
  prepareDecisionOutcome: typeof Domain.prepareDecisionOutcome;
  recordDecisionOutcome: typeof Domain.recordDecisionOutcome;
  answerDecision: typeof Domain.answerActionDecision;
  reopenDecision: typeof Domain.reopenActionDecision;
  withdrawDecision: typeof Domain.withdrawActionDecision;
  listDecisionEvents: typeof Domain.listActionDecisionEvents;
}

/** Core comment threads (wire domain `comments`). */
export interface LensCommentsRuntime {
  review: import("./types/reviews").FileReviewRuntime;
  getReplyStatus: typeof Domain.getCommentReplyStatus;
  latestEntryId: typeof Domain.latestCommentEntryId;
  listTaskSummaries: typeof Domain.listCommentTaskSummaries;
  /** Decision cards' summaries, as tasks', with each decision's open-thread count. */
  listDecisionSummaries: typeof Domain.listCommentDecisionSummaries;
  /** A project's decisions that have a comment thread (the project page's Threads tab). */
  listProjectDecisionSummaries: typeof Domain.listProjectCommentDecisionSummaries;
  listThreads: typeof Domain.listCommentThreads;
  listEntries: typeof Domain.listCommentEntries;
  openThread: typeof Domain.openCommentThread;
  append: typeof Domain.appendComment;
  closeThread: typeof Domain.closeCommentThread;
  reopenThread: typeof Domain.reopenCommentThread;
  listRecipients: typeof Domain.listCommentRecipients;
  addRecipient: typeof Domain.addCommentRecipient;
  removeRecipient: typeof Domain.removeCommentRecipient;
  /** The user's Send: admit a saved comment for explicit thread recipients. */
  admit: typeof Domain.admitComment;
  /** Record a provider's returned evidence for one snapshot recipient. */
  recordReceipt: typeof Domain.recordCommentReceipt;
  /** File reader: compare a commented file with its baseline (relocate, log the change). */
  observeFile: typeof Domain.observeCommentFile;
  /** File reader: a commented file's change entries, newest first. */
  listFileChanges: typeof Domain.listCommentFileChanges;
  /** File ownership: read synthetic owner from Lens store. */
  getFileOwner?: typeof Domain.getCommentFileOwner;
  /** File ownership: assign or clear synthetic owner in Lens store. */
  setFileOwner?: typeof Domain.setCommentFileOwner;
  /** File batch delivery: enumerate all unsent open local user comments for a file. */
  listFileUnsent?: typeof Domain.listCommentFileUnsent;
  /** File batch delivery: ratify or replay one immutable durable batch attempt. */
  prepareDeliveryBatch?: typeof Domain.prepareCommentDeliveryBatch;
  /** File batch delivery: atomically link one delivery receipt to all batch members. */
  recordBatchReceipt?: typeof Domain.recordCommentBatchReceipt;
}

export interface LensProfilesRuntime {
  list: typeof Domain.listProfiles;
  getManagerSnapshot: typeof Domain.getProfileManagerSnapshot;
  save: typeof Domain.saveProfile;
  saveBundle: typeof Domain.saveProfileBundle;
  saveCurrentBundle: typeof Domain.saveCurrentProfileBundle;
  get: typeof Domain.getProfile;
  getActive: typeof Domain.getActiveProfile;
  apply: typeof Domain.applyProfile;
  rename: typeof Domain.renameProfile;
  delete: typeof Domain.deleteProfile;
  getInstructions: typeof Domain.getInstructions;
  updateInstructions: typeof Domain.updateInstructions;
  listScaffoldProfiles: typeof Domain.listScaffoldProfiles;
  getActiveScaffoldProfile: typeof Domain.getActiveScaffoldProfile;
  getScaffoldProfile: typeof Domain.getScaffoldProfile;
  saveScaffoldProfileBundle: typeof Domain.saveScaffoldProfileBundle;
  applyScaffoldProfile: typeof Domain.applyScaffoldProfile;
  deleteScaffoldProfile: typeof Domain.deleteScaffoldProfile;
}

export interface LensProvidersRuntime {
  list: typeof Ipc.listProviders;
  getSubscriptionUsage: typeof Domain.getSubscriptionUsage;
}

export interface LensScaffoldsRuntime {
  list: typeof Ipc.listScaffolds;
  invoke: typeof Ipc.invokeScaffold;
  getState: typeof Ipc.getScaffoldState;
  listStates: typeof Ipc.listScaffoldStates;
  listSessionTools: typeof Ipc.listSessionTools;
  listSessionArtifacts: typeof Ipc.listSessionArtifacts;
  getSchemas: typeof Domain.getScaffoldSchemas;
  getConfigs: typeof Domain.getScaffoldConfigs;
  updateConfigs: typeof Domain.updateScaffoldConfigs;
}

export interface LensWorkspaceRuntime {
  getUserHomePath: typeof Ipc.getUserHomePath;
  readFile: typeof Ipc.readWorkspaceFile;
  readImageThumbnail: typeof Ipc.readWorkspaceImageThumbnail;
  beginFileEdit: typeof Ipc.beginWorkspaceFileEdit;
  saveFileEdit: typeof Ipc.saveWorkspaceFileEdit;
  beginBinaryFileEdit: typeof Ipc.beginWorkspaceBinaryFileEdit;
  readBinaryFile: typeof Ipc.readWorkspaceBinaryFile;
  saveBinaryFileEdit: typeof Ipc.saveWorkspaceBinaryFileEdit;
  saveBinaryFileCopy: typeof Ipc.saveWorkspaceBinaryFileCopy;
  beginStagedBinaryFileEdit: typeof Ipc.beginBinaryWorkspaceFileEdit;
  saveStagedBinaryFileEdit: typeof Ipc.saveBinaryWorkspaceFileEdit;
  discardBinaryFileEdit: typeof Ipc.discardBinaryWorkspaceFileEdit;
  readTree: typeof Ipc.readWorkspaceTree;
  openDefaultApplication: typeof Ipc.openDefaultApplication;
  openExternalEditor: typeof Ipc.openExternalEditor;
  exportConversation: typeof Ipc.exportConversation;
}

export interface LensDisplayRuntime {
  getToolUiDebugDump: typeof Ipc.getToolUiDebugDump;
  getLensUiProjection: typeof Ipc.getLensUiProjection;
  getLensUiProjectionWindow: typeof Ipc.getLensUiProjectionWindow;
  getPactStream: typeof Ipc.getPactStream;
  indexDisplayShape: typeof Ipc.indexDisplayShape;
  getWindow: typeof Ipc.getDisplayWindow;
  hydratePactViewport: typeof Ipc.hydratePactViewport;
  recordLayoutMeasurements: typeof Ipc.recordLayoutMeasurements;
}

export interface LensLogsRuntime {
  sources: typeof Domain.listLogSources;
  ingest: typeof Domain.ingestLogs;
  appendData: typeof Domain.appendLogData;
  appendInteractions: typeof Domain.appendLogInteractions;
  appendRendererEvents: typeof Domain.appendLogRendererEvents;
  search: typeof Domain.searchLogs;
  semanticSearch: typeof Domain.semanticSearchLogs;
  facets: typeof Domain.facetsLogs;
  window: typeof Domain.readLogWindow;
}

export interface LensWindowsRuntime {
  pickFolderPath(): Promise<string | null | undefined>;
  pickImageFilePath(): Promise<string | null | undefined>;
  getPathForFile(file: File): string | null;
  writeImageAttachment(input: LensImageAttachmentWriteInput): Promise<string | null | undefined>;
  runNativeWindowCommand(command: LensNativeWindowCommand): Promise<void>;
  openNativePaneWindow(input: LensNativePaneWindowInput): Promise<void>;
}

export interface LensArtifactsRuntime {
  registerArtifactRoot: typeof ArtifactServer.registerArtifactRoot;
  artifactUrlForPath: typeof ArtifactServer.artifactUrlForPath;
  listArtifactRoots: typeof ArtifactServer.listArtifactRoots;
  registerLocalhost: typeof ArtifactServer.registerLocalhost;
  unregisterLocalhost: typeof ArtifactServer.unregisterLocalhost;
  listLocalhost: typeof ArtifactServer.listLocalhost;
}

export type PluginInteropWireCommandId = `plugins.interop_${string}`;

export interface LensPluginsRuntime {
  invokeInterop(
    command: PluginInteropWireCommandId,
    args: Record<string, unknown>,
  ): Promise<unknown>;
}

export type LensImageAttachmentWriteInput = {
  bytes: ArrayBuffer;
  mimeType: string;
  name: string;
};

export interface LensEventsRuntime {
  subscribe: typeof Domain.subscribe;
  onToken: typeof Ipc.onToken;
  onToolEvent: typeof Ipc.onToolEvent;
  onOverseerEvent: typeof Ipc.onOverseerEvent;
  onSessionUiRowUpsert: typeof Ipc.onSessionUiRowUpsert;
  onDisplayShapeUpdated: typeof Ipc.onDisplayShapeUpdated;
  onSnapshot: typeof Ipc.onSnapshot;
  onTurnComplete: typeof Ipc.onTurnComplete;
  listen<T>(event: string, handler: (payload: T) => void): Promise<UnlistenFn>;
}

export interface LensRuntimeContract {
  info: LensRuntimeInfo;
  capabilities: LensRuntimeCapabilities;
  agents: LensAgentsRuntime;
  chat: LensChatRuntime;
  sessions: LensSessionsRuntime;
  projects: LensProjectsRuntime;
  actionItems: LensActionItemsRuntime;
  comments: LensCommentsRuntime;
  themes: LensThemesRuntime;
  profiles: LensProfilesRuntime;
  providers: LensProvidersRuntime;
  usage?: UsageTransport;
  scaffolds: LensScaffoldsRuntime;
  workspace: LensWorkspaceRuntime;
  display: LensDisplayRuntime;
  logs: LensLogsRuntime;
  windows: LensWindowsRuntime;
  artifacts: LensArtifactsRuntime;
  plugins: LensPluginsRuntime;
  events: LensEventsRuntime;
}
