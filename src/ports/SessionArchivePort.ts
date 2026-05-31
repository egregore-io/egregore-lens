import type { ProjectMeta, SessionMeta } from "@/transport/bridge/sessionBridge";
import type { ChatMessage } from "@/lib/types";

export type { ProjectMeta, SessionMeta };

export type SessionArchivePort = {
  archiveSession(sessionId: string, archived: boolean): Promise<SessionMeta>;
  deleteSession(sessionId: string): Promise<boolean>;
  getSessionTranscript(sessionId: string): Promise<ChatMessage[]>;
  listProjects(): Promise<ProjectMeta[]>;
  listSessions(): Promise<SessionMeta[]>;
};
