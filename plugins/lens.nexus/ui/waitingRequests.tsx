import { humanAgentName } from "@/lib/humanLabels";
import type { WaitingAgentRequest } from "@/ports/attention";
import type { ControlRequestContract } from "@/ui/workbench/contracts/types";
import { exactAgentSideChatTarget } from "./exactAgentSideChat";
import type { HookRequestStore, LaneHookRequest } from "./hookRequests";
import { object } from "./hookRequestTypes";
import { harnessLabel } from "./model";
import { getCachedPeerLink } from "./linksApi";
import { buildPermissionControl, permissionRuleConfirmation } from "./permissionControls";
import { isQuestionSchemaProperties } from "./requestFormSchema";
import { NEXUS_AGENT_LINK_KIND } from "./projectNexusLinkWrite";
import type { NexusUi } from "./runtime";
import { HarnessMark } from "./shared";
import { avatarForMember } from "./store";

const NO_REQUESTS: readonly WaitingAgentRequest[] = [];
const COMMAND_KINDS = new Set(["command", "exec", "execute", "shell", "terminal"]);
const EDIT_KINDS = new Set(["edit", "write"]);

function waitingKind(
  request: LaneHookRequest,
  control: ControlRequestContract,
): WaitingAgentRequest["kind"] {
  if (request.method === "elicitation/create") {
    if (request.mode === "url") return "sign-in";
    const properties = request.requestedSchema?.properties;
    return object(properties) && isQuestionSchemaProperties(properties)
      ? "question"
      : "form";
  }
  const toolKind = request.toolCall.kind?.toLowerCase();
  if (control.presentation?.details?.diffLines?.length || (toolKind && EDIT_KINDS.has(toolKind))) return "edit";
  if ((object(request.toolCall.rawInput) && control.presentation?.detail) || (toolKind && COMMAND_KINDS.has(toolKind))) {
    return "command";
  }
  return "permission";
}

function quickPermissionActions(
  request: LaneHookRequest,
  kind: WaitingAgentRequest["kind"],
): WaitingAgentRequest["quickActions"] {
  if (request.method !== "session/request_permission" || (kind !== "command" && kind !== "edit")) return;
  const allow = request.options.filter((option) => option.kind === "allow_once");
  const deny = request.options.filter((option) => option.kind === "reject_once");
  if (allow.length > 1 || deny.length > 1 || allow.length + deny.length === 0) return;
  return { allow: allow[0]?.optionId, deny: deny[0]?.optionId };
}

type RequestContext = Awaited<ReturnType<NexusUi["waitingRequestContext"]>>;
type ContextRead = { value?: RequestContext };

/** Window-lifetime projection of the same offers watched for the lane controls. */
export function createWaitingRequestSource(ui: NexusUi) {
  const { hookRequests, store } = ui;
  const listeners = new Set<() => void>();
  const context = new Map<string, ContextRead>();
  let lastPending: ReturnType<HookRequestStore["getPendingSnapshot"]> | undefined;
  let lastMembers: ReturnType<typeof store.getSnapshot>["members"] | undefined;
  let lastAvatars: ReturnType<typeof store.getSnapshot>["avatars"] | undefined;
  let lastCanAnswer: boolean | undefined;
  let snapshot = NO_REQUESTS;
  let active = true;

  const assertActive = () => {
    if (!active || store.replacingPublishedAuthority) throw new Error("This request is no longer answerable.");
  };
  const reply: HookRequestStore["reply"] = async (request, answer) => {
    assertActive();
    return hookRequests.reply(request, answer);
  };
  const alwaysAllow: HookRequestStore["alwaysAllow"] = async (request) => {
    assertActive();
    return hookRequests.alwaysAllow(request);
  };

  function refresh(contextChanged = false) {
    if (!active) return;
    const pending = hookRequests.getPendingSnapshot();
    if (!snapshot.length && !pending.length) return;
    const roster = store.getSnapshot();
    const canAnswer = !store.replacingPublishedAuthority;
    if (!contextChanged && pending === lastPending && roster.members === lastMembers &&
        roster.avatars === lastAvatars && canAnswer === lastCanAnswer) return;
    lastPending = pending;
    lastMembers = pending.length ? roster.members : undefined;
    lastAvatars = pending.length ? roster.avatars : undefined;
    lastCanAnswer = canAnswer;
    const keys = new Set<string>();
    // Fail-closed must-hold: permission prompts from remote sessions explicitly
    // marked Talk-only never surface in Needs you with Allow/Deny controls,
    // while owner-link remote sessions stay answerable by the operator.
    const answerablePending = pending.filter((request) => {
      if (request.method !== "session/request_permission") return true;
      if (!request.node) return true;
      return getCachedPeerLink(request.gatewayUrl, request.node)?.mode !== "talk";
    });
    snapshot = answerablePending.length
      ? answerablePending.map((request): WaitingAgentRequest => {
          const member = ui.memberForAgent(request.agentId, request);
          const name = humanAgentName(member?.name, request.agentId);
          const control = buildPermissionControl(request, name, canAnswer, reply, { showDeadline: false, preferDiff: true });
          const { key } = control;
          keys.add(key);
          if (member && !context.has(key)) {
            const read: ContextRead = {};
            context.set(key, read);
            void ui.waitingRequestContext(name, request, request.createdAtMs).then(
              (value) => {
                if (!active || context.get(key) !== read) return;
                read.value = value;
                if (value.lastMessage || value.steps?.length) refresh(true);
              },
              () => {},
            );
          }
          const ruleOffer = permissionRuleConfirmation(request, canAnswer, alwaysAllow);
          const ruleProjectId = request.method === "session/request_permission" ? request.ruleOffer?.projectId ?? null : null;
          const kind = waitingKind(request, control);
          const input = request.method === "session/request_permission" ? request.toolCall.rawInput : undefined;
          const workingDirectory = kind === "command" && object(input) && typeof input.cwd === "string"
            ? input.cwd.trim() || undefined
            : undefined;
          const path = kind === "edit" ? control.presentation?.details?.path : undefined;
          return {
            key,
            kind,
            title: kind === "command"
              ? control.presentation?.detail ?? control.instructions
              : path?.split(/[\\/]/).pop() || control.instructions,
            agent: {
              name,
              seed: member ? avatarForMember(member, roster.avatars).seed : name,
              harnessLabel: harnessLabel(request.harness),
              ...(request.harness === "agy" ? {} : { harnessMark: <HarnessMark kind={request.harness} /> }),
            },
            projectId: ruleProjectId,
            runtimeLink: { kind: NEXUS_AGENT_LINK_KIND, source: request.gatewayUrl, targetId: request.agentId },
            openedAtMs: request.createdAtMs,
            workingDirectory,
            ...context.get(key)?.value,
            control,
            quickActions: quickPermissionActions(request, kind),
            toastActions: request.method === "session/request_permission"
              ? request.options.filter(option => option.kind !== "allow_always" && control.allowedActions.includes(option.optionId))
                .map(option => option.optionId)
              : undefined,
            ruleOffer,
            ...(member ? {
              openLane: (linkedProjectId, inRail) => {
                if (!active || store.replacingPublishedAuthority || !hookRequests.getPendingSnapshot().includes(request)) return;
                const currentMember = ui.memberForAgent(name, request);
                if (!currentMember) return;
                const target = exactAgentSideChatTarget(request, currentMember.name, ruleProjectId ?? linkedProjectId);
                ui.ctx.nav.openSurface(target.surfaceId, target.params, {
                  title: target.title,
                  chatBinding: target.chatBinding,
                  regionAffinity: "right",
                  ...(inRail ? { moveToRegion: true } : {}),
                });
              },
            } : {}),
          };
        })
      : NO_REQUESTS;
    for (const key of context.keys()) {
      if (!keys.has(key)) context.delete(key);
    }
    for (const listener of listeners) listener();
  }

  const offRequests = hookRequests.subscribe(refresh);
  const offRoster = store.subscribe(refresh);
  refresh();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    dispose() {
      active = false;
      offRequests();
      offRoster();
      snapshot = NO_REQUESTS;
      context.clear();
      for (const listener of listeners) listener();
      listeners.clear();
    },
  };
}
