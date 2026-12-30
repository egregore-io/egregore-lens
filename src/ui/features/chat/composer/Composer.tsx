import { useDraftRecovery } from "./draftRecovery";
import { useEffect, useRef, type ReactNode } from "react";
import { useComposerDrafts, type ComposerDraft, type QueuedSend } from "./ComposerDraft";
import { AuxiliaryChatBar } from "./AuxiliaryChatBar";
import { ComposerInput, type ComposerDraftAction } from "./ComposerInput";
import { useChatContract } from "../chatContractContext";
import type { ChatContract } from "@/ui/workbench/contracts";
import { useDraftChatVisit } from "@/stores/session/chatPanes/nativeSessionOwnership";
import "./composer.css";

// Docked composer shape: AuxiliaryChatBar wraps the composer card so it owns
// the full frame — top aux content (action cards, notices, quote/item replies,
// queued messages, working / terminal / files state), the composer input, and
// the bottom scope chip.
//
// Layout (inside AuxiliaryChatBar):
//   TOP    — conditional: action cards / notices / quotes / queued / live activity
//   MIDDLE — lens-docked-composer: the textarea + model/send chrome row
//   BOTTOM — ProjectScopeBar / WorkingDirectoryScopeBar: quiet scope chip row

export function Composer({
  defaultValue,
  onChange,
  draftStore,
  draftAction,
  lookedAt,
  actionBand,
  noticeBand,
  allowMentions = true,
  autoFocus,
}: {
  defaultValue?: string;
  onChange?: (value: string) => void;
  draftStore?: ComposerDraft;
  draftAction?: ComposerDraftAction;
  lookedAt?: QueuedSend["lookedAt"];
  actionBand?: ReactNode;
  noticeBand?: ReactNode;
  allowMentions?: boolean;
  autoFocus?: boolean;
} = {}) {
  // story 2: without a draft store from its owner, the
  // composer takes its chat's draft from the one draft registry
  // (ComposerDraft.ts): one draft per session, so a host that retargets
  // without remounting (the main pane following the selected chat) never
  // carries A's draft into B, and a tab that unmounts (switched away, moved,
  // closed) gets its own draft back when it shows that chat again.
  const contract = useChatContract();
  const drafts = useComposerDrafts();
  // A sessionless draft belongs to its draft visit: each New conversation
  // starts a fresh, isolated draft.
  const draftVisit = useDraftChatVisit().visit;
  const ownedDraft = draftStore ?? drafts.draftFor(sessionDraftKey(contract, draftVisit), defaultValue);
  useDraftRecovery(draftStore ? null : ownedDraft, contract.core.identity.sessionId
    ? "native:" + sessionDraftKey(contract, draftVisit) : null);
  // A draft's first send mints its session and publishes the id before the
  // send settles: hand that sending draft to the minted session, so a
  // refusal restores into the store the pane now shows (never a hidden one).
  const mintedKey = (sessionId: string) => sessionKeyFor(contract, sessionId);
  const mintedKeyRef = useMemoRef(mintedKey);
  useEffect(() => {
    if (draftStore) return undefined;
    const onMinted = (event: Event) => {
      const detail = (event as CustomEvent<{ sessionId?: unknown; attemptId?: unknown }>).detail;
      const sessionId = typeof detail?.sessionId === "string" ? detail.sessionId : "";
      const attemptId = typeof detail?.attemptId === "string" ? detail.attemptId : "";
      // Only the exact attempt's own draft, in this host, moves.
      if (!sessionId || !attemptId) return;
      drafts.handOff(attemptId, mintedKeyRef.current(sessionId));
    };
    // Also when the minted session is detached (the user had already started
    // another conversation): the draft still moves to the session it created.
    window.addEventListener("lens:new-chat-created", onMinted);
    window.addEventListener("lens:draft-session-minted", onMinted);
    return () => {
      window.removeEventListener("lens:new-chat-created", onMinted);
      window.removeEventListener("lens:draft-session-minted", onMinted);
    };
  }, [draftStore, drafts, mintedKeyRef]);
  return (
    <div className="lens-composer-root u-min-w-0">
      <div className="lens-chat-bar-column lens-composer-column u-stack">
        <AuxiliaryChatBar actionBand={actionBand} noticeBand={noticeBand} showWorkingState>
          <div className="lens-docked-composer lens-composer-shell u-stack u-relative">
            <ComposerInput lookedAt={lookedAt} autoFocus={autoFocus} defaultValue={defaultValue} onChange={onChange} draftStore={ownedDraft} draftAction={draftAction} allowMentions={allowMentions} />
          </div>
        </AuxiliaryChatBar>
      </div>
    </div>
  );
}

/** A ref that always holds the latest value. */
function useMemoRef<T>(value: T): { readonly current: T } {
  const ref = useRef(value);
  ref.current = value;
  return ref;
}

/** The draft key of the exact session `sessionId` in this chat. */
function sessionKeyFor(contract: ChatContract, sessionId: string): string {
  const identity = contract.core.identity;
  return `${identity.chatId}\u0000${identity.agentId ?? ""}\u0000session:${sessionId}`;
}

/** The key of the exact session a contract's composer writes for, or, with
 *  no session yet, of its current draft visit (each New conversation gets a
 *  fresh, isolated draft). */
function sessionDraftKey(contract: ChatContract, draftVisit: number): string {
  const identity = contract.core.identity;
  return identity.sessionId
    ? sessionKeyFor(contract, identity.sessionId)
    : `${identity.chatId}\u0000${identity.agentId ?? ""}\u0000draft:${draftVisit}`;
}
