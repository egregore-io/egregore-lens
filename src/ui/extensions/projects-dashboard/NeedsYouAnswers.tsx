// The ways to answer a Needs you item with the box Lens already draws for it.
import { useEffect, useMemo, useState } from "react";
import { Check, Copy, KeyRound, LocateFixed } from "lucide-react";
import type { ControlRequestContract } from "@/ui/workbench/contracts/types";
import { Button, IconButton } from "@/ui/design/primitives";
import { requestPluginSurfaceOpen } from "@/plugin/registerManifestPlugins";
import {
  ASK_USER_ELEMENT_TYPE,
  askUserElementType,
  ChatRowRevealContext,
  fireUserAction,
  InteractiveElementCard,
  useAskUserState,
  useHeldControlPressGuard,
  WaitingControlRequest,
  type AskUserElementPayload,
  type AskUserSet,
  type ChatRowReveal,
  type InteractiveElementInstance,
  type NeedsYouItem,
} from "@/ui/extensions/host";
import { useNeedsYouAnswerDoor } from "./needsYouAskUser";
import { openConversationAt, requestSubject, resolveSignInSessionTarget, systemRequester } from "./needsYouRequest";
import type { NeedsYouQueue } from "./useNeedsYouQueue";
import "./needsYouBadge.css";

export function CopyCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="lens-needs-you-command">
      <code>{command}</code>
      <IconButton
        variant="ghost"
        size="icon-xs"
        aria-label={copied ? "Copied" : "Copy command"}
        title={copied ? "Copied" : "Copy command"}
        onClick={() => fireUserAction(async () => {
          await navigator.clipboard.writeText(command);
          setCopied(true);
        }, { area: "needs-you", action: "copy-command", message: "Could not copy the command." })}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      </IconButton>
    </div>
  );
}

/** A backend sign-in ask, drawn by the chat composer's sign-in row. */
function signInControl(item: NeedsYouItem, queue: NeedsYouQueue): ControlRequestContract {
  const title = requestSubject(item);
  return {
    id: `${item.id}:${item.revision}`,
    key: `needs-you:${item.id}`,
    purpose: "needs_you_sign_in",
    targetId: item.agent_id || null,
    sessionId: null,
    audience: "user",
    instructions: item.detail || title,
    allowedActions: queue.resolve ? ["accept", "decline"] : [],
    metadata: {},
    placement: "dock",
    resolution: null,
    presentation: {
      kind: "sign-in",
      kicker: systemRequester(item) ? "System" : item.agent_name || "Sign in",
      title,
      actionLabels: { accept: "Done", decline: "Cancel" },
      actionTones: { accept: "primary", decline: "danger" },
      ...(item.action?.sign_in_url ? { signInUrl: item.action.sign_in_url } : {}),
    },
    respond: async (action) => {
      const result = await queue.resolve?.({
        id: item.id,
        ...(action === "decline" ? { dismiss: true, resolution_reason: "declined" } : { resolution_reason: "signed in" }),
      });
      if (result && !result.cleared && result.verification?.status === "failed") {
        throw new Error(result.verification.detail?.trim() || "The sign-in was not found yet.");
      }
    },
  };
}

// A system ask without a link still states its account; the same check below applies.
function statedAccountRoute(item: NeedsYouItem): string | null {
  const { harness, accountId, accountRef } = item.metadata ?? {};
  const account = accountId ?? accountRef;
  return systemRequester(item) && typeof harness === "string" && typeof account === "string"
    ? `lens://settings/accounts?action=sign_in&harness=${harness}&accountId=${account}` : null;
}

// Keep this literal route in sync with the attention ingress in needs_you.py.
// Never forward an internal destination to the external browser opener.
function accountSignInTarget(item: NeedsYouItem) {
  const url = item.action?.sign_in_url || statedAccountRoute(item);
  if (!url) return null;
  const match = /^lens:\/\/settings\/accounts\?action=sign_in&harness=(agy|claude|codex|opencode|hermes)&accountId=(acc_[0-7][0-9A-HJKMNP-TV-Z]{25})$/.exec(url);
  if (!match) return null;
  const [, harness, accountId] = match;
  const meta = item.metadata ?? {};
  if ((meta.harness != null && meta.harness !== harness)
    || (meta.accountId != null && meta.accountId !== accountId)
    || (meta.accountRef != null && meta.accountRef !== accountId)) return null;
  return { harness, accountId };
}

export function SignInRow({ item, queue, onOpened, embedded = false }: {
  item: NeedsYouItem;
  queue: NeedsYouQueue;
  onOpened(): void;
  /** Inside a card that says who, what and why, and opens the chat itself. No address is shown there. */
  embedded?: boolean;
}) {
  const pressGuard = useHeldControlPressGuard();
  const control = useMemo(() => signInControl(item, queue), [item, queue]);
  const canOpenSession = Boolean(resolveSignInSessionTarget(item));
  const target = accountSignInTarget(item);
  const [failed, setFailed] = useState(false);
  return (
    <div className="lens-needs-you-signin-card" data-system={systemRequester(item) || undefined}>
      <WaitingControlRequest request={control} pressGuard={pressGuard} {...(embedded ? { signInHost: false } : { layout: "composer" })} />
      {target && (
        <div className="lens-needs-you-open-chat">
          <Button type="button" size="xs" onClick={() => {
            const opened = requestPluginSurfaceOpen("lens.nexus", "nexus", {
              view: "manager", section: "accounts", reSignInRequest: crypto.randomUUID(), ...target,
            }, "Nexus");
            if (opened) onOpened();
            else setFailed(true);
          }}>
            <KeyRound aria-hidden="true" />
            Sign in
          </Button>
          {failed && <span role="alert">Could not open Accounts.</span>}
        </div>
      )}
      {canOpenSession && !embedded ? (
        <div className="lens-needs-you-open-chat">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => jumpToConversation(item, onOpened)}
          >
            <LocateFixed aria-hidden="true" />
            Open session to sign in
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function OpenChatButton({ item, onOpened }: { item: NeedsYouItem; onOpened(): void }) {
  return (
    <div className="lens-needs-you-open-chat">
      <Button variant="ghost" size="xs" onClick={() => jumpToConversation(item, onOpened)}>
        <LocateFixed aria-hidden="true" />
        Open chat at this question
      </Button>
    </div>
  );
}

export function jumpToConversation(item: NeedsYouItem, onOpened: () => void) {
  fireUserAction(() => {
    if (!openConversationAt(item)) throw new Error("The chat can't be opened in this window.");
    onOpened();
  }, { area: "needs-you", action: "open-chat", message: "Could not open the chat." });
}

/**
 * The agent's AskUser question set, drawn by the chat's own AskUser card in
 * its docked frame (badge C2). Answers go out as the direct chat's do; the
 * reply clears the item server-side. Without a reachable agent on the item's
 * Gateway the card is display only, says why, and the jump is the way to answer.
 */
export function AskUserConversation({ item, set, queue, onOpened, embedded = false }: {
  item: NeedsYouItem;
  set: AskUserSet;
  queue: NeedsYouQueue;
  onOpened(): void;
  /** Inside a card that opens the chat itself. */
  embedded?: boolean;
}) {
  const door = useNeedsYouAnswerDoor(item);
  const system = systemRequester(item);
  const agentName = system ? "System" : item.conversation?.agent_name || item.agent_name || "Agent";
  const { refetch, resolve } = queue;
  const send = door.send;
  const instance = useMemo<InteractiveElementInstance<AskUserElementPayload>>(() => ({
    id: set.setId,
    type: ASK_USER_ELEMENT_TYPE,
    ownerKey: `needs-you:${item.id}`,
    rowId: item.conversation?.message_id || item.id,
    mode: set.mode,
    host: {
      ownerLabel: agentName,
      ...(send ? {
        sendPrompt: async (text: string) => {
          await send(text);
          refetch();
        },
      } : {}),
    },
    payload: { set, agentName, system, resolution: null },
  }), [agentName, system, item.conversation?.message_id, item.id, refetch, send, set]);
  const { phase } = useAskUserState(instance);
  // The card's own Dismiss is local, as in the chat; here it also takes the item off the list.
  useEffect(() => {
    if (phase !== "decline" || !resolve) return;
    fireUserAction(
      () => resolve({ id: item.id, dismiss: true, resolution_reason: "dismissed" }),
      { area: "needs-you", action: "dismiss-question", message: "Could not dismiss the question." },
    );
  }, [item.id, phase, resolve]);
  const reveal = useMemo<ChatRowReveal>(() => ({
    reveal: () => jumpToConversation(item, onOpened),
    subscribe: () => () => {},
  }), [item, onOpened]);
  return (
    <div className="lens-needs-you-askuser" data-kind="conversation">
      <ChatRowRevealContext.Provider value={reveal}>
        <InteractiveElementCard instance={instance} type={askUserElementType} />
      </ChatRowRevealContext.Provider>
      {door.reason && phase === "pending" ? (
        <p className="lens-needs-you-askuser-note" role="note">{door.reason} Open the chat to answer.</p>
      ) : null}
      {!embedded && <OpenChatButton item={item} onOpened={onOpened} />}
    </div>
  );
}
