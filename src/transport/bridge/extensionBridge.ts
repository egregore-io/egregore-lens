export {
  getActiveProfile,
  getMessages,
  hasBackendBridge,
  listProjects,
  onTurnComplete,
  saveAgent,
  saveProfileBundle,
  sendMessage,
  startAgentTestRun,
} from "@/lib/ipc";

export type {
  ProjectMeta,
  RestoredMessage,
  TurnCompletePayload,
} from "@/lib/ipc";
