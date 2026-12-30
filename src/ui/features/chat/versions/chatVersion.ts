import { useChatDetail } from "@/lib/lensTheme";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";

/** The ways of drawing one conversation. "today" is the chat of the phone. */
export type ChatVersion = "today" | "sleek" | "detailed";

/** The phone keeps today's chat until it has a version of its own. */
const ON_PHONE = false;

export function useChatVersionsOffered(): boolean {
  const phone = usePhoneLayout();
  return ON_PHONE || !phone;
}

export function useChatVersion(): ChatVersion {
  const offered = useChatVersionsOffered();
  const detail = useChatDetail();
  return offered ? detail : "today";
}
