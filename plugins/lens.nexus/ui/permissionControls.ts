// Project Gateway-owned permissions into the existing chat control request capability.
import { useCallback, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { ControlRequestContract } from "@/ui/workbench/contracts/types";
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

function permissionControl(
  request: Permission,
  agentLabel: string,
  canAnswer: boolean,
  reply: HookRequestStore["reply"],
): ControlRequestContract {
  // Persistent approval requires an explicit, scoped Lens rule.
  const options = request.options.filter(option => option.kind !== "allow_always");
  const allowedActions = options.map((option) => option.optionId);
  let cancel = "cancel";
  while (allowedActions.includes(cancel)) cancel += "_";
  const actionLabels = Object.fromEntries([
    ...options.map((option) => [option.optionId, option.name]),
    [cancel, "Cancel request"],
  ]);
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
      title: request.toolCall.title,
      detail: commandPreview(request.toolCall.rawInput),
      actionLabels,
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
    return { requests, ruleOffers, ruleSettlements };
  }, [rows, lane, agentLabel, canAnswer, binding, store]);
}
