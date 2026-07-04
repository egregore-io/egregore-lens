import type {
  ChatAddOnsContract,
  ChatContract,
} from "./types";
import { unavailableCapability } from "./types";
import { assertChatLanePurity } from "./chatLanePurity";

export type BuildChatContractInput = ChatContract;

export function buildChatContract(
  input: BuildChatContractInput,
): ChatContract {
  return assertChatLanePurity(input);
}

export function createUnavailableChatAddOns(
  reason = "chat add-on not provided",
): ChatAddOnsContract {
  return {
    attachments: unavailableCapability(reason),
    auxiliaries: unavailableCapability(reason),
    context: unavailableCapability(reason),
    controlRequests: unavailableCapability(reason),
    custom: [],
    history: unavailableCapability(reason),
    profile: unavailableCapability(reason),
    queue: unavailableCapability(reason),
    reasoning: unavailableCapability(reason),
    scaffolds: unavailableCapability(reason),
    tools: unavailableCapability(reason),
    voice: unavailableCapability(reason),
  };
}
