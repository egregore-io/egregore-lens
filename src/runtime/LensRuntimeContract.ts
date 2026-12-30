import type { UsageTransport } from "./types/usage";
import type { UnlistenFn } from "@tauri-apps/api/event";
import type * as Ipc from "./implementations/tauriCommands";
import type * as Domain from "./implementations/tauriDomains";
import type * as Analytics from "./implementations/tauriAnalytics";
import type * as SkillFiles from "./implementations/projectSkillFiles";
import type * as ProjectDocs from "./implementations/projectDocs";
import type * as ArtifactServer from "./transports/electronArtifactServer";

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
  supportsNativeWindowControls: boolean;
  supportsFolderPicker: boolean;
  supportsDisplayShapeIndex: boolean;
  supportsMcpServer: boolean;
  supportsRuntimeLogs: boolean;
}

export type LensNativeWindowCommand = "minimize" | "maximize" | "close";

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
  readThemeLook: typeof Domain.readThemeLook;
  readSnippetCss: typeof Domain.readSnippetCss;
  readThemeView: typeof Domain.readThemeView;
  allowViews: typeof Domain.allowThemeViews;
  readFont: typeof Domain.readFontFile;
  addFont: typeof Domain.addFontFile;
  openFolder: typeof Domain.openThemesFolder;
}

export interface LensProjectsRuntime {
  list: typeof Domain.listProjects;
  discover?: typeof Domain.discoverProjectSetup;
  create: typeof Domain.createProject;
  get: typeof Domain.getProject;
  update: typeof Domain.updateProject;
  saveAsset?: typeof Domain.saveProjectAsset;
  readAsset?: typeof Domain.readProjectAsset;
  clearAsset?: typeof Domain.clearProjectAsset;
  listDocs: typeof Domain.listProjectDocs;
  readDoc: typeof Domain.readProjectDoc;
  writeDoc: typeof Domain.writeProjectDoc;
  promoteDoc: typeof Domain.promoteProjectDoc;
  indexDocs: typeof Domain.indexProjectDocs;
  /** Iteration 6 Nerve Center pages: search inside one project's pages (C-029). */
  searchDocs: typeof ProjectDocs.searchProjectDocs;
  /** The project's sections (sections.json, seeded with the six; C-038). */
  readSections: typeof ProjectDocs.readProjectSections;
  addSection: typeof ProjectDocs.addProjectSection;
  /** Rename, hide or show a section, or change its template. */
  updateSection: typeof ProjectDocs.updateProjectSection;
  /** Built-in and project page templates (C-039). */
  listPageTemplates: typeof ProjectDocs.listProjectPageTemplates;
  /** Write a template into a section under a free name (C-040). */
  createPage: typeof ProjectDocs.createProjectPage;
  /** Read receipts for the one local person (C-043). */
  listPageReads: typeof ProjectDocs.listProjectPageReads;
  readProjectKnowledge: typeof ProjectDocs.readProjectKnowledge;
  reviewProjectKnowledge: typeof ProjectDocs.reviewProjectKnowledge;
  readPageCoverage: typeof ProjectDocs.readProjectPageCoverage;
  readPageReview: typeof ProjectDocs.readProjectPageReview;
  approvePage: typeof ProjectDocs.approveProjectPage;
  markPageRead: typeof ProjectDocs.markProjectPageRead;
  resolveCommits: typeof ProjectDocs.resolveProjectCommits;
  readCommit: typeof ProjectDocs.readProjectCommit;
  resolveSymbols: typeof ProjectDocs.resolveProjectSymbols;
  pageHistory: typeof ProjectDocs.readProjectPageHistory;
  pageDiff: typeof ProjectDocs.readProjectPageDiff;
  statistics: typeof ProjectDocs.readProjectStatistics;
  pageInventory: typeof ProjectDocs.readProjectPageInventory;
  enrollPages: typeof ProjectDocs.enrollProjectPages;
  pageState?: typeof ProjectDocs.readProjectPageState;
  gitStatus?: typeof ProjectDocs.readProjectGitStatus;
  capturePendingPages?: typeof ProjectDocs.capturePendingProjectPages;
  finishPartialPage?: typeof ProjectDocs.finishPartialProjectPage;
  reviewTemplate: typeof ProjectDocs.reviewProjectPageTemplate;
  /** Decision alias -> pages citing it (C-075). */
  decisionBacklinks: typeof ProjectDocs.readProjectDecisionBacklinks;
  readDashboardLayout: typeof Domain.readProjectDashboardLayout;
  writeDashboardLayout: typeof Domain.writeProjectDashboardLayout;
  /** Single-copy global team rules `.md` file on disk (`team-rules.md`, D-115). */
  readTeamRulesFile?: typeof SkillFiles.readTeamRulesFile;
  saveTeamRulesFile?: typeof SkillFiles.saveTeamRulesFile;
  /** Single-copy global team brief `.md` file on disk (`team-brief.md`). */
  readTeamBriefFile?: typeof SkillFiles.readTeamBriefFile;
  saveTeamBriefFile?: typeof SkillFiles.saveTeamBriefFile;
  /** A project's skill file (lens-projects or role-<role id>) with its versions. */
  readSkillFile: typeof SkillFiles.readProjectSkillFile;
  /** The project's role policy (default holders and idle alerts per role). */
  readRolePolicy?: typeof SkillFiles.readProjectRolePolicy;
  saveRolePolicy?: typeof SkillFiles.saveProjectRolePolicy;
  /** Project Team role differences stored in team-roles.json. */
  readTeamRoles?: typeof SkillFiles.readTeamRoles;
  saveTeamRoles?: typeof SkillFiles.saveTeamRoles;
  resetTeamRoleToLibrary?: typeof SkillFiles.resetTeamRoleToLibrary;
  takeOutTeamRole?: typeof SkillFiles.takeOutTeamRole;
  putBackTeamRole?: typeof SkillFiles.putBackTeamRole;
  readSkillFileVersion: typeof SkillFiles.readProjectSkillFileVersion;
  /** Saves a new version; a save from an old version is refused. */
  saveSkillFile: typeof SkillFiles.saveProjectSkillFile;
  openWorkspaceFolder: typeof Domain.openProjectWorkspaceFolder;
  /** the project's own mock-ups folder, read-only (optional: older hosts lack it). */
  mockupsPath?: typeof Domain.readProjectMockupsPath;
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
  relinkRuntimeLink?: typeof Domain.relinkProjectRuntimeLink;
  waitingDiscussions?: typeof Domain.waitingDiscussions;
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
  searchBoardItems?(args: { query: string; projectId?: string; limit: number }): Promise<{
    matches: Array<{ itemId: string; passage: string; highlight?: string }>;
  }>;
  generateBoardReport?(args: ({ itemId: string } | { projectId: string }) & {
    kind: "report" | "technical" | "post_mortem" | "review_failure" | "stale_test" | "24_hour";
  }): Promise<{ path: string; warnings: string[] }>;
  list: typeof Domain.listActionItems;
  /** One ticket, archived ones included. Optional: an older runtime reads the whole board. */
  get?: typeof Domain.getActionItem;
  /** Hydrate multiple tickets by ID and/or T-<n> ref in one read. */
  getBatch?: typeof Domain.getActionItemsBatch;
  /** Active project-scoped board links filtered by kind (for phone Mock-ups / Coding). */
  listProjectLinks?: typeof Domain.listProjectItemLinks;
  listAssigned?: typeof Domain.listAssignedActionItems;
  changesSince?: typeof Domain.actionBoardChangesSince;
  create: typeof Domain.createActionItem;
  createWithLinks?: typeof Domain.createBoardItemWithLinks;
  movePlanning?: typeof Domain.moveBoardPlanning;
  reorderTodo?: typeof Domain.reorderBoardTodo;
  update: typeof Domain.updateActionItem;
  delete: typeof Domain.deleteActionItem;
  /** The board's own answer: discussions are shared, and a deleted ticket can come back. A change is
   * announced on the action items refresh event with `sharedDiscussions: true`. */
  sharedDiscussionsEnabled?: typeof Domain.sharedDiscussionsEnabled;
  deleteWithUndo?: typeof Domain.deleteActionItemWithUndo;
  undoDelete?: typeof Domain.undoActionItemDelete;
  checkDuplicates?: typeof Domain.checkActionItemDuplicates;
  archive?: typeof Domain.archiveActionItem;
  restore?: typeof Domain.restoreActionItem;
  listArchived?: typeof Domain.listArchivedActionItems;
  runDedupeSweep?: typeof Domain.runActionDedupeSweep;
  getDedupeSweepSchedule?: typeof Domain.getActionDedupeSweepSchedule;
  setDedupeSweepSchedule?: typeof Domain.setActionDedupeSweepSchedule;
  listAssociations: typeof Domain.listActionItemAssociations;
  addDocument: typeof Domain.addActionItemDocument;
  removeDocument: typeof Domain.removeActionItemDocument;
  readDocumentImage: typeof Domain.readActionItemDocumentImage;
  addLink: typeof Domain.addActionItemLink;
  updateLink: typeof Domain.updateActionItemLink;
  removeLink: typeof Domain.removeActionItemLink;
  listUpdates?: typeof Domain.listActionItemUpdates;
  getSyncConfig?: typeof Domain.getSyncConfig;
  setSyncConfig?: typeof Domain.setSyncConfig;
  getClosePolicy?: typeof Domain.getClosePolicy;
  setClosePolicy?: typeof Domain.setClosePolicy;
  /** board-level Jira connections & per-project routing. Optional: web/mobile runtimes without it read as unavailable. */
  jiraConnections?: typeof Domain.listJiraConnections;
  jiraStatus?: typeof Domain.getJiraStatus;
  jiraConnect?: typeof Domain.connectJira;
  jiraListProjects?: typeof Domain.listJiraProjects;
  jiraProjectLinks?: typeof Domain.listJiraProjectLinks;
  jiraLinkProject?: typeof Domain.linkJiraProject;
  jiraSetInbound?: typeof Domain.setJiraInbound;
  jiraResolveConflict?: typeof Domain.resolveJiraConflict;
  jiraListStatuses?: typeof Domain.listJiraStatuses;
  jiraSetProject?: typeof Domain.setJiraProject;
  jiraSetStatusMapping?: typeof Domain.setJiraStatusMapping;
  jiraListUsers?: typeof Domain.listJiraUsers;
  jiraListPeople?: typeof Domain.listJiraPeople;
  jiraUpsertPerson?: typeof Domain.upsertJiraPerson;
  jiraLinkPerson?: typeof Domain.linkJiraPerson;
  jiraDisconnectImpact?: typeof Domain.getJiraDisconnectImpact;
  jiraDisconnect?: typeof Domain.disconnectJira;
  jiraSyncNow?: typeof Domain.syncJiraNow;
  listBoardLinks?: typeof Domain.listBoardLinks;
  addBoardLink?: typeof Domain.addBoardLink;
  getNudgePause?: typeof Domain.getNudgePause;
  setNudgePause?: typeof Domain.setNudgePause;
  listBoardEvents?: typeof Domain.listBoardEvents;
  listBoardActivity?: typeof Domain.listBoardActivity;
  removeBoardLink?: typeof Domain.removeBoardLink;
  reattributeBoardLink?: typeof Domain.reattributeBoardLink;
  startBoardItem?: typeof Domain.startBoardItem;
  pauseBoardItem?: typeof Domain.pauseBoardItem;
  closeBoardItem?: typeof Domain.closeBoardItem;
  requestBoardSwitch?: typeof Domain.requestBoardSwitch;
  listBoardUnattributed?: typeof Domain.listBoardUnattributed;
  resolveBoardUnattributed?: typeof Domain.resolveBoardUnattributed;
  listReviewRounds?: typeof Domain.listReviewRounds;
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
  /** Group existing tickets into a new story in one write (optional: an older runtime has no door). */
  groupIntoStory?: typeof Domain.groupActionItemsIntoStory;
  /** Decisions (C43): insert-only create, revision-checked transitions, bounded pages. */
  getDecision?: typeof Domain.getActionDecision;
  getDecisionsBatch?: typeof Domain.getActionDecisionsBatch;
  listDecisions: typeof Domain.listActionDecisions;
  createDecision: typeof Domain.createActionDecision;
  updateDecisionMetadata: typeof Domain.updateActionDecisionMetadata;
  prepareDecisionOutcome: typeof Domain.prepareDecisionOutcome;
  recordDecisionOutcome: typeof Domain.recordDecisionOutcome;
  answerDecision: typeof Domain.answerActionDecision;
  reopenDecision: typeof Domain.reopenActionDecision;
  withdrawDecision: typeof Domain.withdrawActionDecision;
  listDecisionEvents: typeof Domain.listActionDecisionEvents;
  /** Cross-project Needs-you attention queue, pushed badge count, and phone Web Push. */
  getNeedsBadgeCount?: typeof Domain.getProjectsNeedsBadgeCount;
  listNeedsYou?: typeof Domain.listNeedsYou;
  requestNeedsYou?: typeof Domain.requestNeedsYou;
  resolveNeedsYou?: typeof Domain.resolveNeedsYou;
  getNeedsYouPushVapidKey?: typeof Domain.getNeedsYouPushVapidKey;
  subscribeNeedsYouPush?: typeof Domain.subscribeNeedsYouPush;
  unsubscribeNeedsYouPush?: typeof Domain.unsubscribeNeedsYouPush;
}

/** Core comment threads (wire domain `comments`). */
export interface LensCommentsRuntime {
  /** Optional capability flags advertised by the active comments bridge. */
  readonly capabilities?: {
    readonly deliveryStates: boolean;
  };
  /** Subscribe to live capability updates when the bridge connects, reconnects, or drops. */
  subscribeCapabilities?(listener: (capabilities: { readonly deliveryStates: boolean }) => void): () => void;
  /** Where the files of comments are. Absent: comments take none here. */
  files?: import("@/ports/attachments/AttachmentStore").AttachmentStore;
  subscribeSubject?(subject: import("./types/comments").CommentSubjectFilter, invalidate: () => void): () => void;
  /** One discussion by its reference (`TH-12`), and the message that a longer reference names. */
  lookup?(ref: string): Promise<{ thread: import("./types/comments").CommentThread; entry: { id: string } | null }>;
  /** Something changed in some discussion. It does not say what: read again. */
  subscribeChanges?(invalidate: () => void): () => void;
  /** Agents' answers that are not in their discussion, by the message's ID, and why. */
  unplacedAnswers?(): Promise<Record<string, NonNullable<import("@/threads/storage/replies").ReplyPlacement["reason"]>>>;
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
  openWithEntry?(subject: Domain.CommentSubject, options: Parameters<typeof Domain.openCommentThread>[1],
    first: { body: string; requestId: string; deliver?: Domain.CommentSendInput; attachments?: Domain.CommentAttachment[] }): Promise<{ thread: Domain.CommentThread; entry: Domain.CommentEntry }>;
  append: typeof Domain.appendComment;
  closeThread: typeof Domain.closeCommentThread;
  reopenThread: typeof Domain.reopenCommentThread;
  listRecipients: typeof Domain.listCommentRecipients;
  addRecipient: typeof Domain.addCommentRecipient;
  removeRecipient: typeof Domain.removeCommentRecipient;
  /** The user's Send: record who a saved comment goes to and get each one's message. */
  address: typeof Domain.addressComment;
  /** The user's Send of a saved comment, all of it: each recipient once, however often this is asked. */
  deliver?(entryId: string, send: Domain.CommentSendInput): Promise<Domain.CommentSendResult>;
  /** The same for several comments of one file, ticket or decision: an agent gets those for it as one message. In the order of `sends`. */
  addressTogether?(sends: { entry_id: string; recipients: Domain.CommentAddressRecipient[] }[]): Promise<Domain.CommentEntryAddressResult[]>;
  deliverTogether?(sends: { entry_id: string; recipients: Domain.CommentAddressRecipient[] }[]): Promise<Domain.CommentSendResult[]>;
  /** Record Nexus's answer for one addressed recipient. */
  recordReceipt: typeof Domain.recordCommentReceipt;
  /** File reader: compare a commented file with its baseline (relocate, log the change). */
  observeFile: typeof Domain.observeCommentFile;
  /** File reader: a commented file's change entries, newest first. */
  listFileChanges: typeof Domain.listCommentFileChanges;
  /** File ownership: read synthetic owner from Lens store. */
  getFileOwner?: typeof Domain.getCommentFileOwner;
  /** File ownership: assign or clear synthetic owner in Lens store. */
  setFileOwner?: typeof Domain.setCommentFileOwner;
  /** A file's open local user comments not sent yet (saved only). */
  listFileUnsent?: typeof Domain.listCommentFileUnsent;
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
  /** Names typed in the Files list. Absent where Lens runs away from the files (a phone). */
  createFile?: typeof Ipc.createWorkspaceFile;
  renameFile?: typeof Ipc.renameWorkspaceFile;
  readFileRecords?: typeof Ipc.readFileRecords;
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

export interface LensAnalyticsRuntime {
  summary: typeof Analytics.getAnalyticsSummary;
  agentUsage: typeof Analytics.getAnalyticsAgentUsage;
  ticketUsage: typeof Analytics.getAnalyticsTicketUsage;
  requestLog: typeof Analytics.getAnalyticsRequestLog;
  getConfig: typeof Analytics.getAnalyticsConfig;
  setConfig: typeof Analytics.setAnalyticsConfig;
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

export type LensCreateLocalFileResult =
  | Readonly<{ status: "created"; path: string }>
  | Readonly<{ status: "cancelled" | "unavailable" | "exists" | "failed" }>;

export interface LensWindowsRuntime {
  pickFolderPath(): Promise<string | null | undefined>;
  /** Exact local path, null if canceled, undefined if there is no native chooser. */
  pickFilePath?(): Promise<string | null | undefined>;
  /** Opens an operator-owned native dialog; never overwrites an existing path. */
  createLocalFile?(startDirectory?: string): Promise<LensCreateLocalFileResult>;
  pickImageFilePath(): Promise<string | null | undefined>;
  getPathForFile(file: File): string | null;
  writeImageAttachment(input: LensImageAttachmentWriteInput): Promise<string | null | undefined>;
  writeFileAttachment?(input: LensFileAttachmentWriteInput): Promise<string | null | undefined>;
  runNativeWindowCommand(command: LensNativeWindowCommand): Promise<void>;
}

export interface LensArtifactsRuntime {
  registerArtifactRoot: typeof ArtifactServer.registerArtifactRoot;
  artifactUrlForPath: typeof ArtifactServer.artifactUrlForPath;
  listArtifactRoots: typeof ArtifactServer.listArtifactRoots;
  registerLocalhost: typeof ArtifactServer.registerLocalhost;
  unregisterLocalhost: typeof ArtifactServer.unregisterLocalhost;
  listLocalhost: typeof ArtifactServer.listLocalhost;
  onLocalhostChange?: typeof ArtifactServer.onLocalhostChange;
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

export type LensFileAttachmentWriteInput = {
  bytes?: ArrayBuffer;
  file?: Blob;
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
  analytics?: LensAnalyticsRuntime;
  windows: LensWindowsRuntime;
  artifacts: LensArtifactsRuntime;
  plugins: LensPluginsRuntime;
  events: LensEventsRuntime;
}
