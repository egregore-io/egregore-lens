import type { ChatEndView } from "@/ui/features/chat/ChatEndPlace";
import { Sculpture } from "../Sculpture";
import "./views.css";
import "./chat.css";

/** The line of the chat ends in the agent: it swims there while it is at work, and rests when it is done. */
export default function ChatEnd({ working }: ChatEndView) {
  return <div className="ds-diver" data-rests={working ? undefined : ""}>
    <svg viewBox="0 0 96 92" preserveAspectRatio="none"><path vectorEffect="non-scaling-stroke" d="M96 0C96 52 0 26 0 92" /></svg>
    <Sculpture form="jellyfish" at={27} zoom={1.16} y={.03} moves={working ? "always" : "never"} />
  </div>;
}
