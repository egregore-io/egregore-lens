import { humanDisplayName } from "@/lib/humanLabels";
import { Check, CircleHelp } from "lucide-react";
import type { ReactNode } from "react";
import { ASK_USER_ELEMENT_TYPE, useAskUserState, type AskUserElementPayload } from "../../chat/askUser/useAskUserState";
import { useInteractiveElements } from "../../chat/interactive/InteractiveElementFrame";
import type { InteractiveElementInstance } from "../../chat/interactive/interactiveElementRegistry";
import { useChatRowReveal } from "../../chat/lens-copilot/revealChatRow";
import { ReferenceChip } from "./ReferenceChip";
import { ReferencePeek, useInsidePeek } from "./ReferencePeek";

export type AskInstance = InteractiveElementInstance<AskUserElementPayload>;

export function isAsk(instance: InteractiveElementInstance): instance is AskInstance {
  return instance.type === ASK_USER_ELEMENT_TYPE;
}

/** The source card passes its set ID. Prose may also name a unique question of this chat. */
export function QuestionReference({ token, written = token, ownerKey, children }: {
  token: string; written?: string; ownerKey?: string; children: ReactNode;
}) {
  const context = useInteractiveElements();
  if (!context || (ownerKey !== undefined && context.ownerKey !== ownerKey)) return <>{children}</>;
  const direct = context.byId.get(token);
  if (ownerKey !== undefined) {
    return direct && isAsk(direct) ? <QuestionChip instance={direct} written={written} /> : <>{children}</>;
  }
  const candidates = context.elements.filter(isAsk).filter(element =>
    element.id === token || element.payload.set.questions.some(question => question.id === token));
  if (candidates.length !== 1) return <>{children}</>;
  const instance = candidates[0];
  return <QuestionChip instance={instance} written={written} questionId={instance.id === token ? undefined : token} />;
}

function QuestionChip({ instance, written, questionId }: { instance: AskInstance; written: string; questionId?: string }) {
  const { phase } = useAskUserState(instance);
  const inside = useInsidePeek();
  const context = useInteractiveElements();
  const { reveal } = useChatRowReveal();
  const open = () => { context?.showInDock(instance.id); reveal(instance.rowId); };
  const Icon = phase === "accept" ? Check : CircleHelp;
  const displayWritten = humanDisplayName(written, "Question");
  const chip = <ReferenceChip as={inside ? "span" : "button"} kind="question" label={displayWritten} written={displayWritten}
    state={phase === "accept" ? "done" : undefined} description={phase === "pending" ? "Open" : phase === "accept" ? "Answered" : "Closed"}
    mark={<Icon aria-hidden="true" />} onClick={inside ? undefined : open} />;
  if (inside) return chip;
  return <ReferencePeek target={{ kind: "question", ownerKey: instance.ownerKey, setId: instance.id, questionId }}
    actions={{ label: "Go to conversation", open }} label={displayWritten + " preview"}>{chip}</ReferencePeek>;
}
