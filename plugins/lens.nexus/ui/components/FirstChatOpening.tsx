import { useMemo, type ReactNode } from "react";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { Composer } from "@/ui/features/chat/composer/Composer";
import type { ComposerDraft } from "@/ui/features/chat/composer/ComposerDraft";
import { buildNexusChatContract, deriveNexusConversationIdentity } from "../chatContract";
import type { NexusUi } from "../runtime";
import { VoiceInput } from "./VoiceInput";
import type { FirstModel } from "../harnessModels";
import type { HarnessModel } from "../model";
import { openingModelFor, PendingWork } from "./PendingWork";
import { nexusSessionProjectScope } from "../sessionProjectScope";

export type OpeningChat = {
  name: string;
  source: string;
  program: string;
  project: string | null;
  text: string;
  when: number;
  draft: ComposerDraft;
  following: readonly string[];
  /** Not sent yet: Lens is still finding out what can answer. */
  waiting?: true;
  /** What it was started on. Undefined where Nexus lists no models. */
  model?: FirstModel | null;
  /** Why there is no list to choose from. */
  noModels: string;
  /** Chosen since, for the next message. */
  next?: HarnessModel;
};

export function FirstChatOpening({ ui, chat, onSubmit, onModel, notice }: {
  ui: NexusUi;
  chat: OpeningChat;
  onSubmit(text: string): Promise<void>;
  onModel(model: HarnessModel): void;
  notice?: ReactNode;
}) {
  const operator = ui.identityName();
  const contract = useMemo(() => buildNexusChatContract({
    chatPlane: ui.ctx.chatPlane!,
    mode: "session",
    target: chat.name,
    operatorName: operator,
    rows: [chat.text, ...chat.following].map((body, index) => ({
      key: `first-message-${index}`, author: operator, authorKind: "human" as const,
      sessionId: null, mine: true, when: chat.when, body,
    })),
    // The chat contract blocks submission while the draft stays editable.
    readOnly: Boolean(notice),
    inFlight: false,
    profile: openingModelFor(chat.program, chat.model, chat.next, onModel, Boolean(notice), chat.noModels),
    projectScope: nexusSessionProjectScope({ remote: false, agentLaunchProject: chat.project }),
    onSubmit,
  }), [ui, chat, operator, onSubmit, onModel, notice]);
  return <ChatPanel
    contract={contract}
    surfaceId={deriveNexusConversationIdentity({ mode: "session", target: chat.name })!.surfaceId}
    className="nx-chat-plane nx-session-chat"
    transcriptAlreadyVisible
    data-opening-exchange="awaiting"
    composer={<Composer draftStore={chat.draft} allowMentions={false} autoFocus
      draftAction={capture => <VoiceInput capture={capture} backend={ui.ctx.backend} />}
      noticeBand={notice ?? <PendingWork key={chat.when} startedAt={chat.when} />} />}
  />;
}
