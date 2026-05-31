export {
  addProjectResource,
  archiveSession,
  createProject,
  deleteSession,
  generateSessionTitle,
  getContextExplorerSnapshot,
  getSessionUiHydration,
  getSessionDetails,
  listRewindSnapshots,
  listProjects,
  listSessions,
  onOverseerEvent,
  onSnapshot,
  onTurnComplete,
  renameSession,
  setSessionProject,
  subscribe,
  updateProject,
  upsertSessionUiState,
} from "@/lib/ipc";

export type {
  OverseerEvent,
  ProjectMeta,
  RewindSnapshotMeta,
  SessionDetailsResult,
  SessionMeta,
} from "@/lib/ipc";
