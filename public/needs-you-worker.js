// Needs-you phone Web Push service worker (T-1252).
// Handles background push delivery and tap-to-open only — zero fetch interception or caching.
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
