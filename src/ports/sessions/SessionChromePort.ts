import type { SessionDetailsResult, SessionMeta } from "@/transport/bridge/sessionBridge";

export type { SessionDetailsResult, SessionMeta };

export type SessionChromePort = {
  readonly activeSessionMeta: SessionMeta | null;
  readonly inFlight: boolean;
  readonly sessionEpisode: number | null;
  readonly sessionId: string | null;
  continueSession(): Promise<void>;
  getSessionDetails(sessionId?: string | null): Promise<SessionDetailsResult>;
  loadSession(sessionId: string): Promise<void>;
};
