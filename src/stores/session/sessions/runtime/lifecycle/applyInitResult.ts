import type { MutableRefObject } from "react";

import type { InitResult } from "@/transport/bridge/sessionRuntimeBridge";
import type { ChatMessage, ContextSnapshot } from "@/lib/types";

export type ReconcileMessages = (
  messages: ChatMessage[],
  options?: { preserveExistingOnEmpty?: boolean },
) => void;

export type ApplySnapshotToolCalls = (
  snapshot: ContextSnapshot,
  source: string,
  options?: { preserveLiveRows?: boolean },
) => void;

export type ApplyInitResultDeps = {
  mountedRef: MutableRefObject<boolean>;
  sessionIdRef: MutableRefObject<string | null>;
  setSessionId: (sessionId: string) => void;
  rememberActiveSessionId: (sessionId: string) => void;
  setSnapshot: (snapshot: ContextSnapshot) => void;
  setReconciledMessages: ReconcileMessages;
  applySnapshotToolCalls: ApplySnapshotToolCalls;
  adoptSessionProfile?: (init: InitResult) => unknown;
  taskIdRef?: MutableRefObject<string | null>;
  acceptActiveTurnEventsRef?: MutableRefObject<boolean>;
  sessionEventDeltasActiveRef?: MutableRefObject<boolean>;
  setInFlight?: (running: boolean) => void;
};

export type ApplyInitResultOptions = {
  mountState?: "agent" | "mounted";
  reconcile?: false | { preserveExistingOnEmpty?: boolean };
  toolCalls?: false | { source: string; preserveLiveRows?: boolean };
  runningState?: boolean;
  adoptProfile?: boolean;
};

export function applyInitResult(
  init: InitResult,
  deps: ApplyInitResultDeps,
  options: ApplyInitResultOptions = {},
) {
  deps.mountedRef.current =
    options.mountState === "mounted" ? true : init.agent_id !== "";

  if (init.session_id) {
    deps.sessionIdRef.current = init.session_id;
    deps.setSessionId(init.session_id);
    deps.rememberActiveSessionId(init.session_id);
  }

  deps.setSnapshot(init.snapshot);

  if (options.runningState) {
    const running = Boolean(init.running);
    if (deps.taskIdRef) deps.taskIdRef.current = init.active_task_id ?? null;
    if (deps.acceptActiveTurnEventsRef) {
      deps.acceptActiveTurnEventsRef.current = running;
    }
    if (deps.sessionEventDeltasActiveRef) {
      deps.sessionEventDeltasActiveRef.current = running;
    }
    deps.setInFlight?.(running);
  }

  if (options.reconcile !== false) {
    deps.setReconciledMessages(
      init.snapshot.messages ?? [],
      options.reconcile,
    );
  }

  if (options.toolCalls) {
    deps.applySnapshotToolCalls(init.snapshot, options.toolCalls.source, {
      preserveLiveRows: options.toolCalls.preserveLiveRows,
    });
  }

  if (options.adoptProfile !== false) {
    deps.adoptSessionProfile?.(init);
  }
}
