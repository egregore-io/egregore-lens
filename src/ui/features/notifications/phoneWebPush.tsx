import { useEffect, useRef, useState } from "react";
import { Bell, BellOff } from "lucide-react";
import { useLensRuntimeOptional } from "@/runtime";
import { Button } from "@/ui/design/primitives";
import "./phoneWebPush.css";

const PREFERENCE_KEY = "lens.phone.needs-you.webpush.v1";
const WORKER_PATH = "/lens/needs-you-worker.js";
const WORKER_SCOPE = "/lens/";
const TAG_PREFIX = "lens-needs-you:";
const LEGACY_TAG = "lens-needs-you";

type PushOptInState = "off" | "on";

const stateListeners = new Set<(next: PushOptInState) => void>();
let registrationPromise: Promise<ServiceWorkerRegistration> | undefined;

function emitPushState(next: PushOptInState): void {
  for (const listener of stateListeners) listener(next);
}

function readPreference(): boolean {
  try {
    return localStorage.getItem(PREFERENCE_KEY) === "on";
  } catch {
    return false;
  }
}

function writePreference(enabled: boolean): void {
  try {
    localStorage.setItem(PREFERENCE_KEY, enabled ? "on" : "off");
  } catch {
    // Private browsing or blocked storage; runtime subscription state still applies.
  }
}

function isMobileRuntime(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.hasAttribute("data-lens-mobile")
  );
}

function hasPushManager(): boolean {
  if (typeof window === "undefined") return false;
  if ("PushManager" in window) return true;
  return (
    typeof ServiceWorkerRegistration !== "undefined" &&
    "pushManager" in ServiceWorkerRegistration.prototype
  );
}

export function getPhonePushUnsupportedReason(): string | null {
  if (!isMobileRuntime() || typeof window === "undefined") return "Not on mobile web.";
  if (!window.isSecureContext) {
    return "Open Lens over HTTPS to enable phone notifications.";
  }
  if (!("serviceWorker" in navigator)) {
    return "This browser does not support background service workers.";
  }
  if (!hasPushManager()) {
    return "This browser does not support Web Push notifications. Open Lens in Chrome and install it to your home screen.";
  }
  if (typeof Notification === "undefined" || typeof Notification.requestPermission !== "function") {
    return "Browser notifications are unavailable here. Open the installed Lens app in Chrome.";
  }
  return null;
}

export function isPhonePushSupported(): boolean {
  return getPhonePushUnsupportedReason() === null;
}

export function urlBase64ToUint8Array(base64Url: string): Uint8Array {
  const cleaned = base64Url.trim();
  const padding = "=".repeat((4 - (cleaned.length % 4)) % 4);
  const base64 = (cleaned + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64Url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function arraysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function extractSubscriptionKeys(subscription: PushSubscription): {
  endpoint: string;
  p256dh: string;
  auth: string;
} | null {
  const endpoint = (subscription.endpoint || "").trim();
  if (!endpoint) return null;
  const serialized = typeof subscription.toJSON === "function" ? subscription.toJSON() : undefined;
  let p256dh = serialized?.keys?.p256dh?.trim() || "";
  let auth = serialized?.keys?.auth?.trim() || "";
  if (!p256dh && typeof subscription.getKey === "function") {
    const raw = subscription.getKey("p256dh");
    if (raw) p256dh = bytesToBase64Url(raw);
  }
  if (!auth && typeof subscription.getKey === "function") {
    const raw = subscription.getKey("auth");
    if (raw) auth = bytesToBase64Url(raw);
  }
  if (!p256dh || !auth) return null;
  return { endpoint, p256dh, auth };
}

function defaultDeviceLabel(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (/Android/i.test(ua)) return "Android phone";
  if (/iPhone|iPad|iOS/i.test(ua)) return "iPhone";
  return "Phone browser";
}

function registerWorker(): Promise<ServiceWorkerRegistration> {
  if (!registrationPromise) {
    registrationPromise = navigator.serviceWorker
      .register(WORKER_PATH, { scope: WORKER_SCOPE })
      .then(() => navigator.serviceWorker.ready)
      .catch((error) => {
        registrationPromise = undefined;
        throw error;
      });
  }
  return registrationPromise;
}

function readDeepLinkItemId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const url = new URL(window.location.href);
    const raw = url.searchParams.get("needsYou");
    if (raw === null) return null;
    url.searchParams.delete("needsYou");
    const nextSearch = url.searchParams.toString();
    const cleaned = `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash}`;
    window.history.replaceState(window.history.state, "", cleaned);
    const trimmed = raw.trim();
    return trimmed || "";
  } catch {
    return null;
  }
}

export function resetPhonePushRegistrationForTests(): void {
  registrationPromise = undefined;
}

/**
 * Explicit opt-in toggle for background phone Web Push notifications (T-1252).
 * Shown only on the mobile web PWA when PushManager + desktop push doors exist.
 */
export function PhoneNotificationOptIn() {
  const actionItems = useLensRuntimeOptional()?.actionItems;
  const getVapidKey = actionItems?.getNeedsYouPushVapidKey;
  const subscribePush = actionItems?.subscribeNeedsYouPush;
  const unsubscribePush = actionItems?.unsubscribeNeedsYouPush;

  const mobile = isMobileRuntime();
  const hasDesktopDoors = Boolean(getVapidKey && subscribePush && unsubscribePush);
  const unsupportedReason = mobile ? getPhonePushUnsupportedReason() : null;
  const canUsePush = mobile && hasDesktopDoors && unsupportedReason === null;

  const [state, setState] = useState<PushOptInState>(() =>
    canUsePush && Notification.permission === "granted" && readPreference() ? "on" : "off",
  );
  const [pending, setPending] = useState(false);
  const [note, setNote] = useState("");

  useEffect(() => {
    stateListeners.add(setState);
    return () => {
      stateListeners.delete(setState);
    };
  }, []);

  useEffect(() => {
    if (!canUsePush) return;
    if (Notification.permission !== "granted" || !readPreference()) {
      setState("off");
      return;
    }
    let cancelled = false;
    void registerWorker()
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => {
        if (cancelled) return;
        const next: PushOptInState = sub ? "on" : "off";
        setState(next);
        if (!sub) writePreference(false);
      })
      .catch(() => {
        if (!cancelled) setState("off");
      });
    return () => {
      cancelled = true;
    };
  }, [canUsePush]);

  if (!mobile || !hasDesktopDoors) {
    return null;
  }

  if (unsupportedReason !== null) {
    return (
      <section className="lens-phone-push-opt-in" aria-label="Phone notifications">
        <Button
          variant="ghost"
          className="lens-phone-push-opt-in-btn"
          disabled
        >
          <BellOff aria-hidden="true" />
          <span>Phone notifications unavailable</span>
        </Button>
        <p className="lens-phone-push-opt-in-note" role="status">
          {unsupportedReason}
        </p>
      </section>
    );
  }

  if (!getVapidKey || !subscribePush || !unsubscribePush) {
    return null;
  }

  async function toggle() {
    if (!getVapidKey || !subscribePush || !unsubscribePush) return;
    setPending(true);
    setNote("");
    try {
      if (state === "on") {
        const reg = await registerWorker();
        const existing = await reg.pushManager.getSubscription();
        if (existing) {
          const endpoint = existing.endpoint;
          try {
            await existing.unsubscribe();
          } catch {
            // Still remove from desktop so no further pushes are sent.
          }
          if (endpoint) {
            await unsubscribePush({ endpoint });
          }
        }
        writePreference(false);
        emitPushState("off");
        return;
      }

      if (Notification.permission !== "granted") {
        const result = await Notification.requestPermission();
        if (result !== "granted") {
          setNote("Allow notifications in your browser settings.");
          writePreference(false);
          emitPushState("off");
          return;
        }
      }

      const [reg, vapid] = await Promise.all([registerWorker(), getVapidKey()]);
      if (!vapid?.public_key) {
        throw new Error("missing VAPID public key");
      }
      const expectedKey = urlBase64ToUint8Array(vapid.public_key);
      let subscription = await reg.pushManager.getSubscription();
      if (subscription) {
        const existingKeyRaw = subscription.options?.applicationServerKey;
        const existingKey = existingKeyRaw ? new Uint8Array(existingKeyRaw) : null;
        if (existingKey && !arraysEqual(existingKey, expectedKey)) {
          await subscription.unsubscribe().catch(() => {});
          subscription = null;
        }
      }
      if (!subscription) {
        subscription = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: expectedKey as BufferSource,
        });
      }
      const keys = extractSubscriptionKeys(subscription);
      if (!keys) {
        throw new Error("browser push subscription is missing encryption keys");
      }
      await subscribePush({
        endpoint: keys.endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        label: defaultDeviceLabel(),
      });
      writePreference(true);
      emitPushState("on");
    } catch {
      setNote("Phone notifications are unavailable here.");
    } finally {
      setPending(false);
    }
  }

  const enabled = state === "on";
  return (
    <section className="lens-phone-push-opt-in" aria-label="Phone notifications">
      <Button
        variant="ghost"
        className="lens-phone-push-opt-in-btn"
        aria-pressed={enabled}
        disabled={pending}
        onClick={() => void toggle()}
      >
        {enabled ? <BellOff aria-hidden="true" /> : <Bell aria-hidden="true" />}
        <span>{enabled ? "Turn off phone notifications" : "Turn on phone notifications"}</span>
      </Button>
      {note && (
        <p className="lens-phone-push-opt-in-note" role="status">
          {note}
        </p>
      )}
    </section>
  );
}

/**
 * Keeps an opted-in phone Web Push subscription synced with the desktop host,
 * clears lingering shade notifications when the queue empties, and opens the
 * tapped Needs-you item from either a live SW message or a cold `?needsYou=` URL.
 */
export function usePhoneNeedsYouPush(
  phone: boolean,
  entryCount: number,
  queueReady: boolean,
  onOpenItem: (itemId: string | null) => void,
  onRefreshQueue?: () => void,
): void {
  const actionItems = useLensRuntimeOptional()?.actionItems;
  const getVapidKey = actionItems?.getNeedsYouPushVapidKey;
  const subscribePush = actionItems?.subscribeNeedsYouPush;

  const openRef = useRef(onOpenItem);
  const refreshRef = useRef(onRefreshQueue);
  const pendingDeepLinkRef = useRef<string | null>(null);
  const resyncedRef = useRef(false);
  const previousCountRef = useRef<number | null>(null);

  useEffect(() => {
    openRef.current = onOpenItem;
  }, [onOpenItem]);

  useEffect(() => {
    refreshRef.current = onRefreshQueue;
  }, [onRefreshQueue]);

  // Capture cold-launch `?needsYou=<id>` once on mount.
  useEffect(() => {
    if (!phone) return;
    const itemId = readDeepLinkItemId();
    if (itemId !== null) {
      pendingDeepLinkRef.current = itemId;
      refreshRef.current?.();
    }
  }, [phone]);

  // Deliver the captured cold-launch deep-link once the queue is ready.
  useEffect(() => {
    if (!phone || !queueReady || pendingDeepLinkRef.current === null) return;
    const itemId = pendingDeepLinkRef.current;
    pendingDeepLinkRef.current = null;
    openRef.current(itemId || null);
  }, [phone, queueReady, entryCount]);

  // Listen for notification-tap postMessage from the registered service worker.
  useEffect(() => {
    if (!phone || !isPhonePushSupported()) return;
    const expectedScript = new URL(WORKER_PATH, window.location.origin).href;
    function onMessage(event: MessageEvent) {
      if (event.data?.type !== "lens:needsYouOpen") return;
      if (event.origin && event.origin !== window.location.origin) return;
      const source = event.source as ServiceWorker | null;
      if (source && source.scriptURL && source.scriptURL !== expectedScript) return;
      const itemId = typeof event.data?.itemId === "string" ? event.data.itemId.trim() : "";
      refreshRef.current?.();
      openRef.current(itemId || null);
    }
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", onMessage);
    };
  }, [phone]);

  // Silently re-sync an already opted-in browser subscription on phone boot.
  useEffect(() => {
    if (!phone || !isPhonePushSupported() || !getVapidKey || !subscribePush) return;
    if (resyncedRef.current) return;
    if (Notification.permission !== "granted" || !readPreference()) return;
    resyncedRef.current = true;
    void (async () => {
      try {
        const [reg, vapid] = await Promise.all([registerWorker(), getVapidKey()]);
        if (!vapid?.public_key) return;
        const expectedKey = urlBase64ToUint8Array(vapid.public_key);
        let sub = await reg.pushManager.getSubscription();
        if (!sub) {
          writePreference(false);
          emitPushState("off");
          return;
        }
        const existingKeyRaw = sub.options?.applicationServerKey;
        const existingKey = existingKeyRaw ? new Uint8Array(existingKeyRaw) : null;
        if (existingKey && !arraysEqual(existingKey, expectedKey)) {
          await sub.unsubscribe().catch(() => {});
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: expectedKey as BufferSource,
          });
        }
        const keys = extractSubscriptionKeys(sub);
        if (!keys) return;
        await subscribePush({
          endpoint: keys.endpoint,
          p256dh: keys.p256dh,
          auth: keys.auth,
          label: defaultDeviceLabel(),
        });
      } catch {
        // Silent background resync; user can manually toggle if needed.
      }
    })();
  }, [phone, getVapidKey, subscribePush]);

  // Close lingering OS notifications when the Needs-you queue drains to zero.
  useEffect(() => {
    if (!phone || !isPhonePushSupported()) {
      previousCountRef.current = null;
      return;
    }
    const prev = previousCountRef.current;
    previousCountRef.current = entryCount;
    if (prev !== null && prev > 0 && entryCount === 0 && readPreference()) {
      void registerWorker()
        .then(async (reg) => {
          if (typeof reg.getNotifications !== "function") return;
          const notices = await reg.getNotifications();
          for (const notice of notices) {
            if (notice.tag === LEGACY_TAG || notice.tag.startsWith(TAG_PREFIX)) {
              notice.close();
            }
          }
        })
        .catch(() => {});
    }
  }, [phone, entryCount]);
}
