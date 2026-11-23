import { readAskUserTranscriptSet, type AskUserSet } from "@/ui/features/chat/askUser/askUserModel";
import { defineLensCommand } from "./lensCommands";

/**
 * The second registered Lens command: questions for the operator, drawn as
 * the same card the `lens_ask_user` tool gets. The payload is the tool's own
 * arguments (questions, and optionally mode and expires_in_seconds) plus
 * `id`, the set id the answers will name; the tool's validation applies
 * unchanged, so an envelope and a tool call with the same questions draw the
 * same card. The whole body must be the object (no trailing text).
 */
export const ASK_USER_COMMAND = defineLensCommand<AskUserSet>({
  type: "ask-user",
  description: "Questions for the operator, 1-4 with 2-4 options each (drawn as the ask-user card).",
  read({ payload, id }, { when }) {
    const { id: _id, ...args } = payload;
    void _id;
    return readAskUserTranscriptSet(args, id, when);
  },
});
