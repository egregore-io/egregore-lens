export type SessionLayoutSnapshot = Record<string, unknown> | null;

export type LayoutStatePort = {
  readonly sessionId: string | null;
  readonly sessionLayout: SessionLayoutSnapshot;
  persistSessionLayout(layout: Record<string, unknown>): Promise<void>;
};
