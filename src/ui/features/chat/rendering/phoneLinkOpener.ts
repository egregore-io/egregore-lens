import { openLinkFromPhone as openPhoneLink } from "@/lib/phoneLinks";
import { openFileInApp } from "@/ui/features/references/chips/referenceSource";
import { parseLocalFileLink } from "./localFileLink";

export { isPhoneApp, phoneLinkTarget, type PhoneLinkTarget } from "@/lib/phoneLinks";

/**
 * The shared phone link door (`@/lib/phoneLinks`) for chat and wiki links:
 * an in-app target uses the caller's own route when given, else a local file
 * path opens in Files. Returns false off the phone.
 */
export function openLinkFromPhone(
  event: { preventDefault(): void } | null | undefined,
  href: string | null | undefined,
  options?: { openInApp?: () => void },
): boolean {
  return openPhoneLink(event, href, {
    openInApp: options?.openInApp ?? (() => {
      const local = parseLocalFileLink({ href: href ?? undefined, text: "" });
      if (local) openFileInApp(local.path, null, local.line);
    }),
  });
}
