import { useSyncExternalStore } from "react";
import type {
  AuxiliaryChatBubble,
  ChatStreamItem,
  ChatStreamRow,
  Role,
  ToolCallChip,
} from "@/lib/types";
import { groupToolCalls } from "@/workspace/workspaceChat";

export type ChatSimulationSnapshot = {
  stream: ChatStreamRow[];
  streaming: string;
  inFlight: boolean;
  ready: boolean;
  bootError: string | null;
};

export type SimulatedMessageInput = {
  kind?: "message";
  id?: string;
  role: Role;
  content: string;
  timestamp?: number;
};

export type SimulatedToolInput = {
  kind: "tool_call";
  id?: string;
  name: string;
  params?: Record<string, unknown>;
  status?: ToolCallChip["status"];
  result?: unknown;
  error?: string;
  timestamp?: number;
  toolCallId?: string | null;
  sequence?: number | null;
};

export type SimulatedAuxiliaryInput = Partial<AuxiliaryChatBubble> & {
  kind: "auxiliary";
  name?: string;
  summary: string;
};

export type ChatSimulationItemInput =
  | ChatStreamItem
  | ChatStreamRow
  | SimulatedMessageInput
  | SimulatedToolInput
  | SimulatedAuxiliaryInput;

export type ChatSimulationInput = Partial<Omit<ChatSimulationSnapshot, "stream">> & {
  stream?: ChatSimulationItemInput[];
};

export type ChatSimulationApi = {
  set: (input: ChatSimulationInput) => ChatSimulationSnapshot;
  append: (...items: ChatSimulationItemInput[]) => ChatSimulationSnapshot;
  clear: () => void;
  get: () => ChatSimulationSnapshot | null;
  user: (content: string, patch?: Partial<SimulatedMessageInput>) => ChatStreamItem;
  assistant: (content: string, patch?: Partial<SimulatedMessageInput>) => ChatStreamItem;
  tool: (name: string, params?: Record<string, unknown>, patch?: Partial<SimulatedToolInput>) => ChatStreamItem;
  auxiliary: (summary: string, patch?: Partial<SimulatedAuxiliaryInput>) => ChatStreamItem;
  sample: () => ChatSimulationSnapshot;
};

declare global {
  interface Window {
    lensChatSim?: ChatSimulationApi;
  }
}

const listeners = new Set<() => void>();
let snapshot: ChatSimulationSnapshot | null = null;
let nextId = 1;
let bridgeInstalled = false;
const DEV_SIMULATION_ENABLED = import.meta.env.DEV;

export function useChatSimulation(): ChatSimulationSnapshot | null {
  return useSyncExternalStore(
    subscribeChatSimulation,
    getChatSimulation,
    getChatSimulation,
  );
}

export function getChatSimulation(): ChatSimulationSnapshot | null {
  if (!DEV_SIMULATION_ENABLED) return null;
  return snapshot;
}

export function setChatSimulation(input: ChatSimulationInput): ChatSimulationSnapshot {
  assertDevSimulation();
  snapshot = normalizeSimulation(input);
  emit();
  return snapshot;
}

export function appendChatSimulation(
  ...items: ChatSimulationItemInput[]
): ChatSimulationSnapshot {
  assertDevSimulation();
  snapshot = normalizeSimulation({
    ...(snapshot ?? defaultSimulation()),
    stream: [...(snapshot?.stream ?? []), ...items],
  });
  emit();
  return snapshot;
}

export function clearChatSimulation(): void {
  if (!DEV_SIMULATION_ENABLED) return;
  snapshot = null;
  emit();
}

export function installChatSimulationApi(): void {
  if (typeof window === "undefined") return;
  if (!DEV_SIMULATION_ENABLED) {
    delete window.lensChatSim;
    return;
  }
  window.lensChatSim ??= createChatSimulationApi();
  installChatSimulationMessageBridge();
  installChatSimulationQueryBoot();
}

function createChatSimulationApi(): ChatSimulationApi {
  return {
    set: setChatSimulation,
    append: appendChatSimulation,
    clear: clearChatSimulation,
    get: getChatSimulation,
    user: (content, patch) => makeMessage("user", content, patch),
    assistant: (content, patch) => makeMessage("assistant", content, patch),
    tool: (name, params, patch) => makeTool(name, params, patch),
    auxiliary: (summary, patch) => makeAuxiliary(summary, patch),
    sample: () =>
      setChatSimulation({
        stream: [
          makeMessage("user", "Hello"),
          makeMessage(
            "assistant",
            "Hello. This is a simulated assistant message rendered without touching the backend.",
          ),
          makeTool("shell_execute", { command: "cd ~/tests/react-pretext && ls -la" }),
          makeAuxiliary("Loaded the worker context and started watching this turn.", {
            detail: "wake · 31ms",
          }),
          makeMessage(
            "assistant",
            "A longer simulated paragraph follows so we can inspect wrapping. The renderer should keep this text in the transcript column, keep the user bubble on the right, and keep tool rows attached to the turn above them.",
          ),
          makeMessage(
            "user",
            "This is a longer user message that should wrap inside the bubble instead of drifting out of it.",
          ),
        ],
      }),
  };
}

function installChatSimulationMessageBridge(): void {
  if (bridgeInstalled || typeof window === "undefined") return;
  bridgeInstalled = true;
  window.addEventListener("message", (event) => {
    const data = event.data;
    if (!isChatSimulationRequest(data)) return;
    let result: ChatSimulationSnapshot | null = null;
    let error: string | null = null;
    try {
      if (data.action === "set") {
        result = setChatSimulation(data.payload ?? {});
      } else if (data.action === "append") {
        result = appendChatSimulation(...(data.items ?? []));
      } else if (data.action === "clear") {
        clearChatSimulation();
      } else if (data.action === "sample") {
        result = window.lensChatSim?.sample() ?? null;
      } else if (data.action === "get") {
        result = getChatSimulation();
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }

    event.source?.postMessage(
      {
        type: "lens:chat-sim:result",
        requestId: data.requestId ?? null,
        result,
        error,
      },
      { targetOrigin: event.origin || "*" },
    );
  });
}

function installChatSimulationQueryBoot(): void {
  if (!DEV_SIMULATION_ENABLED || typeof window === "undefined") return;
  const params = new URLSearchParams(window.location.search);
  if (params.get("lens-chat-sim") !== "sample") return;
  window.requestAnimationFrame(() => {
    if (snapshot) return;
    window.lensChatSim?.sample();
  });
}

function subscribeChatSimulation(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(): void {
  listeners.forEach((listener) => listener());
}

function normalizeSimulation(input: ChatSimulationInput): ChatSimulationSnapshot {
  return {
    ...defaultSimulation(),
    ...input,
    stream: groupToolCalls((input.stream ?? []).flatMap(normalizeSimulationItem)),
    streaming: input.streaming ?? "",
    inFlight: input.inFlight ?? false,
    ready: input.ready ?? true,
    bootError: input.bootError ?? null,
  };
}

function normalizeSimulationItem(item: ChatSimulationItemInput): ChatStreamItem[] {
  if (item.kind === "tool_call_group") {
    return item.calls;
  }
  if (item.kind === "tool_call") {
    return [makeTool(item.name, item.params, item)];
  }
  if (item.kind === "message") {
    return [makeMessage(item.role, item.content, item)];
  }
  if (item.kind === "auxiliary") {
    return [makeAuxiliary(item.summary, item)];
  }
  return [makeMessage(item.role, item.content, item)];
}

function defaultSimulation(): ChatSimulationSnapshot {
  return {
    stream: [],
    streaming: "",
    inFlight: false,
    ready: true,
    bootError: null,
  };
}

function makeMessage(
  role: Role,
  content: string,
  patch: Partial<SimulatedMessageInput> = {},
): ChatStreamItem {
  return {
    id: patch.id ?? `sim-msg-${nextId++}`,
    kind: "message",
    role,
    content,
    timestamp: patch.timestamp ?? Date.now(),
  };
}

function makeTool(
  name: string,
  params: Record<string, unknown> = {},
  patch: Partial<SimulatedToolInput> = {},
): ChatStreamItem {
  const id = patch.id ?? `sim-tool-${nextId++}`;
  return {
    id,
    kind: "tool_call",
    name,
    params,
    status: patch.status ?? "done",
    result: patch.result,
    error: patch.error,
    timestamp: patch.timestamp ?? Date.now(),
    toolCallId: patch.toolCallId ?? id,
    sequence: patch.sequence ?? null,
  };
}

function makeAuxiliary(
  summary: string,
  patch: Partial<SimulatedAuxiliaryInput> = {},
): ChatStreamItem {
  return {
    id: patch.id ?? `sim-aux-${nextId++}`,
    kind: "auxiliary",
    auxKind: patch.auxKind ?? "overseer",
    name: patch.name ?? "Overseer",
    phase: patch.phase ?? "start",
    status: patch.status ?? "running",
    summary,
    reason: patch.reason ?? null,
    detail: patch.detail ?? null,
    result: patch.result ?? null,
    error: patch.error ?? null,
    timestamp: patch.timestamp ?? Date.now(),
    runId: patch.runId ?? null,
    triggerId: patch.triggerId ?? null,
    eventCount: patch.eventCount,
  };
}

installChatSimulationApi();

function isChatSimulationRequest(value: unknown): value is {
  type: "lens:chat-sim";
  action: "set" | "append" | "clear" | "sample" | "get";
  requestId?: string;
  payload?: ChatSimulationInput;
  items?: ChatSimulationItemInput[];
} {
  if (!DEV_SIMULATION_ENABLED) return false;
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { type?: unknown; action?: unknown };
  return (
    candidate.type === "lens:chat-sim" &&
    (candidate.action === "set" ||
      candidate.action === "append" ||
      candidate.action === "clear" ||
      candidate.action === "sample" ||
      candidate.action === "get")
  );
}

function assertDevSimulation(): void {
  if (!DEV_SIMULATION_ENABLED) {
    throw new Error("Chat simulation is only available in development.");
  }
}
