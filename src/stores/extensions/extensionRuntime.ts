import {
  getActiveProfile,
  getMessages,
  hasBackendBridge,
  listProjects,
  onTurnComplete,
  saveAgent,
  saveProfileBundle,
  sendMessage,
  startAgentTestRun,
  type ProjectMeta,
  type RestoredMessage,
  type TurnCompletePayload,
} from "@/transport/bridge/extensionBridge";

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
};

export type {
  ProjectMeta,
  RestoredMessage,
  TurnCompletePayload,
};
