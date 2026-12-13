import { useSyncExternalStore } from "react";

const key = "lens.phone.dictation";
let volatileChoice: string | undefined;
function subscribe(refresh: () => void) {
  window.addEventListener(key, refresh);
  window.addEventListener("storage", refresh);
  return () => {
    window.removeEventListener(key, refresh);
    window.removeEventListener("storage", refresh);
  };
}
function read() {
  try { return (volatileChoice ?? localStorage.getItem(key)) === "whisper" ? "whisper" : "phone"; }
  catch { return volatileChoice ?? "phone"; }
}
export function useDictationSource() {
  return useSyncExternalStore(subscribe, read, () => "phone");
}
export function chooseDictationSource(value: string) {
  try { localStorage.setItem(key, value); volatileChoice = undefined; }
  catch { volatileChoice = value; }
  window.dispatchEvent(new Event(key));
}
