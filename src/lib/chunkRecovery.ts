const pending = new WeakMap<Error, Promise<boolean>>();
const guard = "lens:asset-upgrade";
let upgraded = false;
export function isAssetReload() { return upgraded; }
export function pendingRecovery(error: Error) { return pending.get(error); }

// Both the APK and browser load the HTML over HTTPS. Only hashed assets
// can come from the APK. Compare entry URLs, never execute the fetched HTML.
function entry(doc: Document) {
  const src = doc.querySelector('script[type="module"][src]')?.getAttribute("src");
  if (!src) return;
  const url = new URL(src, location.href);
  if (url.origin === location.origin)
    return /^\/lens\/assets\/index-([\w-]{8})\.js$/.exec(url.pathname)?.[1];
}

export function installChunkRecovery(reload = () => location.reload()) {
  const current = entry(document);
  const { lensUpgrade, ...prior } = history.state ?? {};
  upgraded = !!current && lensUpgrade === current;
  if (lensUpgrade) history.replaceState(prior, "");
  let checking: Promise<boolean> | undefined;
  async function check() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch("/lens/", {
        cache: "no-store", redirect: "error", signal: controller.signal,
      });
      if (!response.ok) return false;
      const next = entry(new DOMParser().parseFromString(await response.text(), "text/html"));
      if (!next || current === next || sessionStorage.getItem(guard) === next) return false;
      sessionStorage.setItem(guard, next);
      window.dispatchEvent(new Event("lens:before-asset-reload"));
      history.replaceState({ ...history.state, lensUpgrade: next }, "");
      reload();
      return true;
    } catch {
      return false; // Offline, signed out or storage blocked: keep the normal retry.
    } finally {
      clearTimeout(timer);
    }
  }
  function onFailure(event: Event) {
    const error = (event as Event & { payload?: Error }).payload;
    // Vite reports arbitrary exceptions thrown while evaluating modules too.
    if (!current || !error || !/^(Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS for )/i.test(error.message)) return;
    const result = checking ??= check();
    pending.set(error, result);
    void result.then(reloading => {
      if (!reloading) {
        pending.delete(error);
        if (checking === result) checking = undefined;
      }
    });
  }
  window.addEventListener("vite:preloadError", onFailure);
  return () => window.removeEventListener("vite:preloadError", onFailure);
}
