import type {
  ActiveProfileResult,
  SendMode,
  SessionMeta,
} from "@/lib/ipc";
import type { ChatStreamRow } from "@/lib/types";
import type {
  ChatHydrationStatus,
  ReadonlyBranchView,
  ReasoningEffort,
} from "@/workspace/workspaceTypes";

export type ChatSessionStatus =
  | "booting"
  | "ready"
  | "running"
  | "readonly"
  | "error";

export type ChatInput = {
  mode?: SendMode;
  text: string;
};

export type ModelSelection = {
  provider: string;
  reasoningEffort: ReasoningEffort;
};

export type ChatPort = {
  readonly activeModel: ModelSelection | null;
  readonly activeProfile: ActiveProfileResult | null;
  readonly activeSessionMeta: SessionMeta | null;
  readonly apiMode: SendMode;
  readonly bootError: string | null;
  readonly chatHydrationStatus: ChatHydrationStatus;
  readonly chatViewport: Record<string, unknown> | null;
  readonly inFlight: boolean;
  readonly readonlyBranchView: ReadonlyBranchView | null;
  readonly ready: boolean;
  readonly rows: ChatStreamRow[];
  readonly sessionId: string | null;
  readonly status: ChatSessionStatus;
  readonly streamingText: string;

  continueSession(): Promise<void>;
  rememberViewport(
    surface: string,
    viewport: Record<string, unknown>,
    state?: Record<string, unknown>,
  ): void;
  sendMessage(input: ChatInput): Promise<void>;
  setModel(model: ModelSelection): Promise<void>;
  stop(): Promise<void>;
};
