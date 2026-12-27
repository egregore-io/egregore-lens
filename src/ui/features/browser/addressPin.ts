const KEY = "lens.browser.addressPinned";

export function readAddressPin(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "true";
  } catch {
    return false;
  }
}

export function writeAddressPin(pinned: boolean) {
  try {
    window.localStorage.setItem(KEY, String(pinned));
  } catch {
    // The choice still holds for this pane.
  }
}
