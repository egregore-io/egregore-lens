import { phoneMedia } from "@/lib/phoneMedia";
import { installPhoneHistory } from "@/lib/phoneHistory";

// Fallback before the workbench has registered its first surface.
function handlePhoneBack(event: Event) {
  if (event.defaultPrevented) return;
  const dialog = document.querySelector<HTMLDialogElement>("dialog[open]");
  if (dialog) {
    event.preventDefault();
    if (dialog.dispatchEvent(new Event("cancel", { cancelable: true }))) dialog.close();
    return;
  }
  const overlays = document.querySelectorAll<HTMLElement>(
    ':is([role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]):not([hidden],[aria-hidden="true"],[data-state="closed"])',
  );
  const top = Array.from(overlays).reverse().find(el => el.getClientRects().length && !el.closest("[inert]"));
  if (top) {
    event.preventDefault();
    const focus = document.activeElement;
    const target = focus && top.contains(focus) ? focus : top;
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    return;
  }
  const back = document.querySelector<HTMLButtonElement>('.lens-phone-head button[aria-label="Back"]:enabled');
  if (back) {
    event.preventDefault();
    back.click();
  }
}

/** A TWA can expose a desktop-sized layout viewport even on a phone.
 * Screen dimensions, unlike innerWidth, survive rotation and page zoom. */
export function installPhoneViewport() {
  const narrow = phoneMedia();
  if (!narrow) return;
  const root = document.documentElement;
  const hints = (navigator as Navigator & { userAgentData?: { mobile: boolean } }).userAgentData;
  const shortSide = Math.min(screen.width, screen.height);
  const handset = hints?.mobile || /\b(?:iPhone|iPod|Android\b.*\bMobile)\b/i.test(navigator.userAgent)
    || (navigator.maxTouchPoints > 0 && shortSide > 0 && shortSide <= 600);
  const sync = () => root.toggleAttribute("data-lens-phone", handset || narrow.matches);
  sync();
  const uninstallHistory = root.hasAttribute("data-lens-phone") ? installPhoneHistory() : undefined;
  narrow.addEventListener("change", sync);
  window.addEventListener("lens:android-back", handlePhoneBack);
  return () => {
    uninstallHistory?.();
    window.removeEventListener("lens:android-back", handlePhoneBack);
    narrow.removeEventListener("change", sync);
    root.removeAttribute("data-lens-phone");
  };
}
