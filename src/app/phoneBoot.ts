type Stage = "main_start" | "main_loaded" | "css_ready" | "css_slow" |
  "css_error" | "main_error" | "paint";
type Trace = (stage: Stage) => void;

export function registerPhoneAssets() {
  // Share the existing push registration, including when notifications are off.
  // Neither a worker update nor access to persistent storage gates the socket.
  try {
    void navigator.serviceWorker?.register("/lens/needs-you-worker.js", {
      scope: "/lens/",
    }).catch(() => {});
  } catch { /* Private browsing can disable service workers. */ }
}

export async function startPhoneApp(load: () => Promise<unknown>, trace: Trace) {
  const root = document.getElementById("root");
  const cover = root?.querySelector<HTMLElement>("[data-lens-boot]");
  const styles = Array.from(document.querySelectorAll<HTMLLinkElement>("link[data-lens-main-style]"));
  if (root && cover && styles.length) {
    // React owns #root as soon as it starts. Keep the recovery link outside it.
    root.before(cover);
    root.inert = true;
    root.style.visibility = "hidden";
  }
  const label = cover?.querySelector("span");
  const timer = window.setTimeout(() => {
    if (label) label.textContent = "Waiting for Lens styles…";
    trace("css_slow");
  }, 5000);
  // The page itself is one of the things that a slow line keeps the person waiting for.
  const slow = window.setTimeout(() => {
    if (label) label.textContent = "The connection is slow. Lens is still loading.";
  }, 8000);
  const ready = Promise.all(styles.map(hint => new Promise<void>((resolve, reject) => {
    // Vite skips an already linked stylesheet. Reuse the preload URL and
    // credentials, append after mobile.css and apply only once downloaded.
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.media = "print";
    link.crossOrigin = hint.crossOrigin;
    link.href = hint.href;
    link.onload = () => { link.media = "all"; resolve(); };
    link.onerror = () => reject(new Error("Unable to preload CSS for " + link.href));
    document.head.append(link);
  }))).then(() => {
    clearTimeout(timer);
    trace("css_ready");
  }, error => {
    clearTimeout(timer);
    trace("css_error");
    window.dispatchEvent(Object.assign(new Event("vite:preloadError", { cancelable: true }), { payload: error }));
    throw error;
  });
  trace("main_start");
  try {
    await Promise.all([ready, load().then(() => trace("main_loaded"), error => {
      trace("main_error");
      throw error;
    })]);
  } finally {
    clearTimeout(timer);
    clearTimeout(slow);
  }
  if (root && cover && styles.length) {
    root.style.removeProperty("visibility");
    root.inert = false;
    cover.remove();
  }
  requestAnimationFrame(() => requestAnimationFrame(() => trace("paint")));
}
