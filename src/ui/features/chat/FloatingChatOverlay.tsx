import { useState } from "react";
import { useLayoutMax } from "@/stores/workbench/layout";
import { useChatPort } from "@/stores/session/sessions";
import { ChatContractProvider } from "./chatContractContext";
import { LensChatHistory, chatPortToContract } from "./lens-copilot";
import { AuxiliaryChatBar } from "./composer/AuxiliaryChatBar";
import { ComposerInput } from "./composer/ComposerInput";
import {
  ChatComposerOwnerProvider,
  createComposerInstanceId,
} from "./composer/composerRouting";

// Floating chat overlay used when a non-center slot is maximized. The docked
// chat panel is hidden, so this keeps the same chat affordance available at the
// bottom of the viewport.

export function FloatingChatOverlay() {
  const { maximized } = useLayoutMax();
  const chat = useChatPort();
  const [open, setOpen] = useState(false);
  const [composerOwnerId] = useState(createComposerInstanceId);
  if (!maximized || maximized === "center") return null;

  const contract = chatPortToContract(chat, {
    chatId: "floating-overlay",
    scope: "primary",
    surfaceId: "floating-overlay",
  });

  return (
    <ChatContractProvider contract={contract}>
      <ChatComposerOwnerProvider ownerId={composerOwnerId}>
        <div className="lens-chat-shell-floating-layer">
          <div className="lens-chat-shell-floating-column u-stack">
            {open ? (
              <div
                className="lens-floating-transcript lens-chat-shell-floating-transcript"
                data-open="true"
              >
                <LensChatHistory contract={contract} />
              </div>
            ) : null}

            <AuxiliaryChatBar
              forceVisible
              showWorkingState
              transcriptOpen={open}
              onToggleTranscript={() => setOpen((value) => !value)}
              className="lens-chat-shell-floating-bar"
            >
              <div className="lens-floating-composer lens-chat-shell-floating-composer u-relative">
                <ComposerInput placeholder="Ask for follow-up changes" slim />
              </div>
            </AuxiliaryChatBar>
          </div>
        </div>
      </ChatComposerOwnerProvider>
    </ChatContractProvider>
  );
}
