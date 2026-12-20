// Needs-you phone Web Push service worker (T-1252).
// Cache only the release's fingerprinted code and styles. The entry, manifest,
// sign-in, RPC and other user-specific traffic always go through the Gateway.
const ASSET_CACHE = "lens-renderer-assets-v1";
const ASSET_LIMIT = 768;
const ASSET_PATH = /^\/lens\/assets\/[A-Za-z0-9_-][A-Za-z0-9_.-]*-[A-Za-z0-9_-]{8}\.(m?js|css)$/;

function validAsset(response, extension) {
  if (response?.status !== 200 || response.redirected || response.type !== "basic") return false;
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  return extension === "css" ? mime === "text/css" :
    mime === "application/javascript" || mime === "text/javascript";
}

async function lookupAsset(url) {
  // Storage may be disabled, or stalled while a browser background task runs.
  let timer;
  try {
    return await Promise.race([
      (async () => {
        const cache = await caches.open(ASSET_CACHE);
        return { cache, hit: await cache.match(url) };
      })(),
      new Promise(resolve => { timer = setTimeout(() => resolve({}), 250); }),
    ]);
  } catch {
    return {};
  } finally {
    clearTimeout(timer);
  }
}

// Coalesce concurrent chunk writes into one FIFO trim per wave.
let writers = 0;
async function saveAsset(cache, url, copy) {
  writers++;
  try {
    // A URL-only key keeps request headers out of storage.
    await cache.put(url, copy);
  } finally {
    if (--writers === 0) {
      const keys = await cache.keys();
      const excess = keys.length - ASSET_LIMIT;
      if (excess > 0) await Promise.all(keys.slice(0, excess).map(key => cache.delete(key)));
    }
  }
}

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET" || request.mode === "navigate" || request.headers.has("range")) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.search || url.hash) return;
  const match = ASSET_PATH.exec(url.pathname);
  if (!match) return;

  const result = (async () => {
    const { cache, hit } = await lookupAsset(url.href);
    if (validAsset(hit, match[1])) return { response: hit };
    const response = await fetch(request);
    if (!cache || !validAsset(response, match[1])) return { response };
    return { response, saved: saveAsset(cache, url.href, response.clone()) };
  })();
  // Stream immediately. Quota errors during background persistence may never
  // turn a successful transfer into a failed import.
  event.respondWith(result.then(item => item.response));
  event.waitUntil(result.then(item => item.saved).catch(() => {}));
});

const TAG_PREFIX = "lens-needs-you:";
const LEGACY_TAG = "lens-needs-you";
const ICON_PATH = "/lens/lens-mobile-512.png";
const FALLBACK_BODY = "Open Lens to review a pending request.";

function titleForKind(kind) {
  if (kind === "decision") return "Lens · Decision";
  if (kind === "conversation") return "Lens · Conversation";
  if (kind === "action") return "Lens · Action";
  return "Lens · Needs you";
}

function parsePushPayload(event) {
  const fallback = { id: "", kind: "action", reason: FALLBACK_BODY };
  if (!event.data) return fallback;
  try {
    const parsed = event.data.json();
    if (!parsed || typeof parsed !== "object") return fallback;
    const id = typeof parsed.id === "string" ? parsed.id.trim().slice(0, 128) : "";
    const kind = typeof parsed.kind === "string" ? parsed.kind.trim().toLowerCase() : "action";
    const rawReason = typeof parsed.reason === "string" ? parsed.reason.replace(/\s+/g, " ").trim() : "";
    return {
      id,
      kind,
      reason: rawReason ? rawReason.slice(0, 160) : FALLBACK_BODY,
    };
  } catch {
    return fallback;
  }
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  const payload = parsePushPayload(event);
  event.waitUntil((async () => {
    const scope = self.registration.scope;
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const foreground = pages.some(
      (client) =>
        typeof client.url === "string" &&
        client.url.startsWith(scope) &&
        (client.visibilityState === "visible" || client.focused === true),
    );
    if (foreground) return;
    const tag = payload.id ? TAG_PREFIX + payload.id : LEGACY_TAG;
    await self.registration.showNotification(titleForKind(payload.kind), {
      body: payload.reason,
      tag,
      renotify: false,
      icon: ICON_PATH,
      badge: ICON_PATH,
      data: { id: payload.id, kind: payload.kind },
    });
  })());
});

self.addEventListener("notificationclick", (event) => {
  const tag = event.notification.tag || "";
  if (tag !== LEGACY_TAG && !tag.startsWith(TAG_PREFIX)) return;
  event.notification.close();
  const data = event.notification.data && typeof event.notification.data === "object"
    ? event.notification.data
    : null;
  const itemId = data && typeof data.id === "string" ? data.id.trim() : "";
  event.waitUntil((async () => {
    const scope = self.registration.scope;
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const page = pages.find(
      (client) =>
        typeof client.url === "string" &&
        client.url.startsWith(scope) &&
        (!client.frameType || client.frameType === "top-level"),
    );
    if (!page) {
      const target = itemId
        ? new URL("?needsYou=" + encodeURIComponent(itemId), scope).href
        : scope;
      return self.clients.openWindow(target);
    }
    await page.focus();
    page.postMessage({ type: "lens:needsYouOpen", itemId });
  })());
});
