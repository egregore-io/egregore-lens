import { useMemo } from "react";
import { useChatPort } from "@/stores/session/sessions";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import {
  buildChatContract,
  createUnavailableChatAddOns,
  type ChatContract,
} from "@/ui/workbench/contracts";
import { chatPortToContract } from "@/ui/features/chat/lens-copilot";
import { useNativeSessionShellFolder } from "@/ui/terminal/useNativeSessionShellFolder";
import { useEgregoreSessionChatPane } from "./useEgregoreSessionChatPane";

export function useChatPaneContract(options: {
  pane?: WorkbenchPane;
  paneId?: string;
}): ChatContract {
  const chat = useChatPort();
  const binding = options.pane?.chatBinding;
  const { folder: localSessionFolder, retry: retryLocalSessionFolder } = useNativeSessionShellFolder(
    !binding && chat.activeSessionMeta?.id === chat.sessionId ? chat.sessionId : null,
  );
  const paneId = options.paneId ?? options.pane?.id ?? "chat";
  const egregoreSessionContract = useEgregoreSessionChatPane({
    binding: binding?.resolverId === "egregore.session" ? binding : null,
    paneId,
    title: options.pane?.title ?? "Session",
  });

  return useMemo(() => {
    if (binding?.resolverId === "egregore.session") {
      return egregoreSessionContract;
    }

    if (binding) {
      return buildChatContract({
        core: {
          identity: {
            chatId: `unresolved:${binding.resolverId}`,
            scope: "secondary",
            sessionId: null,
            surfaceId: paneId,
            chatBinding: binding,
          },
          transcript: {
            hydrationStatus: "idle",
            projectionMode: "current_surface",
            viewport: null,
            messages: [],
            rows: [],
            toolCalls: [],
            snapshot: null,
          },
          composer: {
            mode: "stream",
            readonly: true,
            disabledReason: "unresolved chat binding",
            submit() {},
          },
          lifecycle: {
            status: "error",
            ready: false,
            inFlight: false,
            bootError: `Unresolved chat binding: ${binding.resolverId}`,
            activeSessionMeta: null,
          },
        },
        addOns: createUnavailableChatAddOns("unresolved chat binding"),
      });
    }

    return chatPortToContract(chat, {
      chatId: paneId,
      scope: "primary",
      surfaceId: paneId,
      localSessionFolder,
      retryLocalSessionFolder,
    });
  }, [binding, chat, egregoreSessionContract, localSessionFolder, retryLocalSessionFolder, paneId]);
}
