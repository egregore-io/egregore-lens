// Project Gateway-owned permissions into the existing chat control request capability.
import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type {
  ControlRequestContract,
  ControlRequestDetails,
  ControlRequestDiffLine,
  ControlRequestSettledNotice,
} from "@/ui/workbench/contracts/types";
import type { ExactAgentIdentity } from "./exactAgentSideChat";
import type { HookRequestStore, LaneHookRequest, RuleDispatchOutcome } from "./hookRequests";

export type PermissionRuleConfirmation = {
  requestId: string;
  projectId: string;
  toolId: string;
  commandLabel?: string;
  actionDigest: string;
  confirm(): Promise<RuleDispatchOutcome>;
};

type Permission = Extract<LaneHookRequest, { method: "session/request_permission" }>;
const EMPTY: readonly LaneHookRequest[] = [];

function commandPreview(input: unknown): string | undefined {
  if (typeof input === "string") return input;
  if (!input || typeof input !== "object" || !("command" in input)) return undefined;
  const command = input.command;
  if (typeof command === "string") return command;
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    return JSON.stringify(command);
  }
}

function firstPreviewLine(text: string): string {
  const first = text.split("\n").find((line) => line.trim().length > 0) ?? text;
  return first.replace(/\s*\\$/, "").trim();
}

function parseDiffLines(text: string): ControlRequestDiffLine[] {
  return text.split("\n").map((line) => ({
    kind: line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx",
    text: line,
  }));
}

function permissionDetails(input: unknown): ControlRequestDetails | undefined {
  const cmd = commandPreview(input);
  if (cmd !== undefined) {
    return {
      previewLine: firstPreviewLine(cmd),
      command: cmd,
    };
  }
  if (!input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const path =
    typeof record.path === "string"
      ? record.path
      : typeof record.file_path === "string"
        ? record.file_path
        : typeof record.filePath === "string"
          ? record.filePath
          : undefined;
  if (typeof record.diff === "string" || typeof record.patch === "string") {
    const rawDiff = (record.diff ?? record.patch) as string;
    const diffLines = parseDiffLines(rawDiff);
    const firstChanged = diffLines.find((line) => line.kind !== "ctx")?.text ?? diffLines[0]?.text ?? "";
    return {
      path,
      diffLines,
      previewLine: path ? `${path}  ${firstChanged}`.trim() : firstChanged,
    };
  }
  if (
    (typeof record.old_string === "string" || typeof record.oldText === "string") &&
    (typeof record.new_string === "string" || typeof record.newText === "string")
  ) {
    const oldText = (record.old_string ?? record.oldText) as string;
    const newText = (record.new_string ?? record.newText) as string;
    const diffLines: ControlRequestDiffLine[] = [
      ...oldText.split("\n").map((line): ControlRequestDiffLine => ({ kind: "del", text: `- ${line}` })),
      ...newText.split("\n").map((line): ControlRequestDiffLine => ({ kind: "add", text: `+ ${line}` })),
    ];
    const firstAdded = diffLines.find((line) => line.kind === "add")?.text ?? "";
    return {
      path,
      diffLines,
      previewLine: path ? `${path}  ${firstAdded}`.trim() : firstAdded,
    };
  }
  try {
    const formattedArgs = JSON.stringify(input, null, 2);
    if (!formattedArgs) return undefined;
    const compact = JSON.stringify(input);
    return {
      path,
      formattedArgs,
      previewLine: path ? `${path}  ${compact}`.trim() : compact,
    };
  } catch {
    return undefined;
  }
}

function formatPermissionTitle(toolCall: Permission["toolCall"]): string {
  const kind = toolCall.kind?.trim();
  if (!kind) return toolCall.title;
  const prefix = `${kind}:`;
  if (toolCall.title.toLowerCase().startsWith(prefix.toLowerCase())) {
    return toolCall.title;
  }
  return `${kind}: ${toolCall.title}`;
}

function buildSettledNotice(rows: readonly LaneHookRequest[]): ControlRequestSettledNotice | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (
      row.method !== "session/request_permission" ||
      row.state === "pending" ||
      row.settledAtMs === undefined
    ) {
      continue;
    }
    const key = `${row.requestId}:${row.settledAtMs}:${row.state}:${row.resolvedBy ?? ""}`;
    if (row.state === "delivery_unknown") {
      return {
        key,
        state: "unknown",
        summary:
          row.error === "request_detached"
            ? "Request detached"
            : row.error === "persistence_failed"
              ? "Could not save response"
              : "Outcome unknown",
        detail: "Check the terminal",
        settledAtMs: row.settledAtMs,
      };
    }
    if (row.state === "expired") {
      return {
        key,
        state: "expired",
        summary: "Expired",
        detail: row.toolCall.title,
        settledAtMs: row.settledAtMs,
      };
    }
    if (row.state === "dismissed") {
      return {
        key,
        state: row.resolvedBy === "tui" ? "tui" : "expired",
        summary: row.resolvedBy === "cancelled" ? "Cancelled" : "Dismissed",
        detail: row.toolCall.title,
        settledAtMs: row.settledAtMs,
      };
    }
    if (row.resolvedBy === "tui") {
      return {
        key,
        state: "tui",
        summary: "Answered",
        detail: row.toolCall.title,
        settledAtMs: row.settledAtMs,
      };
    }
    return {
      key,
      state: "lens",
      summary: row.approvalRuleId
        ? "Allowed by rule"
        : row.resolvedBy === "policy"
          ? "Allowed by policy"
          : "Answered in Lens",
      detail: row.toolCall.title,
      settledAtMs: row.settledAtMs,
    };
  }
  return null;
}

function permissionControl(
  request: Permission,
  agentLabel: string,
  canAnswer: boolean,
  reply: HookRequestStore["reply"],
): ControlRequestContract {
  // Persistent approval requires an explicit, scoped Lens rule.
  const options = request.options.filter((option) => option.kind !== "allow_always");
  const allowedActions = options.map((option) => option.optionId);
  let cancel = "cancel";
  while (allowedActions.includes(cancel)) cancel += "_";
  const actionLabels = Object.fromEntries([
    ...options.map((option) => [option.optionId, option.name]),
    [cancel, "Cancel request"],
  ]);
  const actionTones = Object.fromEntries< "primary" | "default" | "danger" >([
    ...options.map((option): [string, "primary" | "default" | "danger"] => [
      option.optionId,
      option.kind === "allow_once"
        ? "primary"
        : option.kind === "reject_once" || option.kind === "reject_always"
          ? "danger"
          : "default",
    ]),
    [cancel, "danger"],
  ]);
  const actionShortcuts = Object.fromEntries(
    options.slice(0, 4).map((option, index) => [option.optionId, String(index + 1)]),
  );
  return {
    id: request.requestId,
    key: JSON.stringify([request.gatewayUrl, request.agentId, request.sessionId, request.runtimeId, request.requestId]),
    targetId: request.agentId,
    sessionId: request.sessionId,
    purpose: "tool_permission",
    audience: "user",
    placement: "dock",
    resolution: null,
    answering: request.submitting || !canAnswer,
    instructions: request.toolCall.title,
    allowedActions: [...allowedActions, cancel],
    metadata: {},
    presentation: {
      kicker: `${agentLabel} · ${request.harness}`,
      title: formatPermissionTitle(request.toolCall),
      detail: commandPreview(request.toolCall.rawInput),
      actionLabels,
      actionTones,
      actionShortcuts,
      deadlineAtMs: request.deadlineAtMs,
      deadlineMs: request.deadlineMs,
      details: permissionDetails(request.toolCall.rawInput),
    },
    async respond(action) {
      if (!canAnswer || request.submitting) throw new Error("This request is read-only.");
      if (action === cancel) return reply(request, { outcome: { outcome: "cancelled" } });
      if (!allowedActions.includes(action)) throw new Error("Choose an offered permission option.");
      return reply(request, { outcome: { outcome: "selected", optionId: action } });
    },
  };
}

export function usePermissionControls(
  store: Pick<HookRequestStore, "watchLane" | "forLane" | "subscribe" | "reply" | "alwaysAllow">,
  lane: ExactAgentIdentity | null,
  agentLabel: string,
  canAnswer: boolean,
) {
  useEffect(() => (lane ? store.watchLane(lane) : undefined), [lane, store]);
  const snapshot = useCallback(() => (lane ? store.forLane(lane) : EMPTY), [lane, store]);
  const rows = useSyncExternalStore(store.subscribe, snapshot, snapshot);
  // Retained handlers from a previously displayed lane lose authority, even
  // when another surface still subscribes to that lane's background watch.
  const binding = useMemo(() => ({ active: false }), [lane, store, canAnswer]);
  useLayoutEffect(() => {
    binding.active = true;
    return () => {
      binding.active = false;
    };
  }, [binding]);
  return useMemo(() => {
    if (!lane) return undefined;
    const reply: HookRequestStore["reply"] = async (request, answer) => {
      if (!binding.active) throw new Error("This lane is no longer active.");
      await store.reply(request, answer);
    };
    const permissions = rows.filter(
      (request): request is Permission =>
        request.method === "session/request_permission" && request.state === "pending",
    );
    const requests = permissions.map((request) => permissionControl(request, agentLabel, canAnswer, reply));
    const settledNotice = permissions.length === 0 ? buildSettledNotice(rows) : null;
    const ruleOffers: PermissionRuleConfirmation[] = [];
    for (const request of permissions) {
      if (!canAnswer || request.submitting || !request.ruleOffer) continue;
      const { projectId, toolId, actionDigest, commandLabel } = request.ruleOffer;
      ruleOffers.push({
        requestId: request.requestId,
        projectId,
        toolId,
        actionDigest,
        commandLabel,
        async confirm() {
          if (!binding.active) throw new Error("This lane is no longer active.");
          return store.alwaysAllow(request);
        },
      });
    }
    const ruleSettlements = rows.flatMap((request) =>
      request.state === "settled" && request.resolvedBy === "lens" && request.approvalRuleId
        ? [{ requestId: request.requestId, ruleId: request.approvalRuleId }]
        : [],
    );
    return { requests, settledNotice, ruleOffers, ruleSettlements };
  }, [rows, lane, agentLabel, canAnswer, binding, store]);
}
