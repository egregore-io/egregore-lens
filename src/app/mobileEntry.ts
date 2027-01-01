import {
  getMobileConnectionDetail, hasInterruptedSend, installMobileTransport,
  isMobileAuthRequired, retryMobileConnection, subscribeMobileConnection,
  type MobileConnectionDetail,
} from "@/runtime/mobile";
import "@/ui/design/foundations/tokens.css";
import "@/ui/design/patterns/phone/phoneMeasures.css";
import "@/ui/design/patterns/phone/phoneParts.css";
import "./mobile.css";
import { phoneLoadsSlowly, subscribePhoneLoading } from "@/lib/phoneLoading";
import { decodeBase64BytesOrThrow } from "@/lib/base64";
import { installPhoneViewport } from "./phoneViewport";

/** What the screen loses in height, in px, before it is taken for a keyboard. */
const KEYBOARD_AT_LEAST = 120;

/** How long "Connected" stays up after the phone recovers on its own. */
export const CONNECTED_NOTICE_MS = 3000;

function clockTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** the plain connection state the phone shows. */
export function connectionText(detail: MobileConnectionDetail, now = Date.now()): string {
  if (detail.status === "connected") return "Connected";
  const since = detail.disconnectedAt === undefined ? "" : clockTime(detail.disconnectedAt);
  if (detail.status === "disconnected" || detail.offline) {
    return since ? `Disconnected since ${since}` : "Disconnected";
  }
  if (detail.status === "connecting") return "Connecting…";
  if (detail.nextRetryAt === undefined) return "Reconnecting (trying now)";
  const seconds = Math.max(1, Math.ceil((detail.nextRetryAt - now) / 1000));
  return `Reconnecting (next try in ${seconds}s)`;
}

/** What the person reads when something has not opened for a while. */
export function slowLoadingText(detail: MobileConnectionDetail): string {
  return detail.status === "reconnecting" ? "The line was cut. Lens is trying again." : "The connection is slow. Lens is still loading.";
}

function b64urlToBytes(input: string): Uint8Array {
  return decodeBase64BytesOrThrow(input, "mobile.passkey_b64url", { urlSafe: true });
}

function bytesToB64url(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function performInPlacePasskeyUnlock(): Promise<boolean> {
  const nativeAuth = (window as Window & { lensAuth?: { postMessage(msg: string): void } }).lensAuth;
  if (nativeAuth && typeof PublicKeyCredential === "undefined") {
    nativeAuth.postMessage("unlock");
    return true;
  }
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials?.get) {
    return false;
  }
  const chRes = await fetch("/api/v1/device-auth/challenge", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ role: "owner" }),
  });
  if (!chRes.ok) return false;
  const ch = (await chRes.json()) as {
    challengeId: string;
    challengeB64: string;
    keyEpoch: number;
    webAuthnRpId?: string;
  };
  const cred = (await navigator.credentials.get({
    publicKey: {
      challenge: b64urlToBytes(ch.challengeB64) as BufferSource,
      rpId: ch.webAuthnRpId || window.location.hostname,
      userVerification: "required",
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  if (!cred || !cred.response) return false;
  const assertion = cred.response as AuthenticatorAssertionResponse;
  const verifyRes = await fetch("/api/v1/device-auth/verify", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      challengeId: ch.challengeId,
      credentialId: bytesToB64url(cred.rawId),
      keyEpoch: ch.keyEpoch,
      assertion: {
        authenticatorDataB64: bytesToB64url(assertion.authenticatorData),
        clientDataJsonB64: bytesToB64url(assertion.clientDataJSON),
        signatureB64: bytesToB64url(assertion.signature),
      },
    }),
  });
  return verifyRes.ok;
}

export { tracePhoneBoot } from "@/runtime/mobile";

export function connectWorkbench() {
  const html = document.documentElement;
  html.dataset.lensMobile = "true";
  installPhoneViewport();
  document.head.querySelectorAll('link[rel="icon"]').forEach(icon => icon.remove());
  for (const [rel, file] of [
    ["icon", "lens-mobile.svg"],
    ["apple-touch-icon", "lens-mobile-512.png"],
    ["manifest", "lens.webmanifest"],
  ]) {
    const link = document.createElement("link");
    link.rel = rel;
    link.href = "/lens/" + file;
    if (rel === "manifest") link.crossOrigin = "use-credentials";
    document.head.append(link);
  }
  const viewport = window.visualViewport;
  if (viewport) {
    let lastHeight = "";
    let lastTop = "";
    let viewportRaf = 0;
    let width = 0;
    let tallest = 0;
    const sync = () => {
      viewportRaf = 0;
      if (viewport.scale > 1.01) return;
      const nextHeight = viewport.height + "px";
      const nextTop = viewport.offsetTop + "px";
      if (nextHeight !== lastHeight) {
        lastHeight = nextHeight;
        // Turned round it is another screen. On the same one only a keyboard takes so much.
        if (viewport.width !== width) { width = viewport.width; tallest = 0; }
        tallest = Math.max(tallest, viewport.height);
        html.toggleAttribute("data-phone-keyboard", tallest - viewport.height > KEYBOARD_AT_LEAST);
        html.style.setProperty("--mobile-height", nextHeight);
      }
      if (nextTop !== lastTop) {
        lastTop = nextTop;
        html.style.setProperty("--mobile-top", nextTop);
      }
    };
    const scheduleSync = () => {
      if (viewportRaf) return;
      if (typeof window.requestAnimationFrame === "function") {
        viewportRaf = window.requestAnimationFrame(sync);
      } else {
        sync();
      }
    };
    sync();
    viewport.addEventListener("resize", scheduleSync);
    viewport.addEventListener("scroll", scheduleSync);
  }

  const bar = document.createElement("aside");
  bar.className = "lens-connection";
  bar.setAttribute("role", "status");
  const message = document.createElement("span");
  const retry = document.createElement("button");
  retry.textContent = "Retry";
  retry.onclick = retryMobileConnection;
  const unlock = document.createElement("button");
  unlock.textContent = "Unlock with passkey";
  unlock.hidden = true;
  const enter = document.createElement("a");
  enter.href = "/lens/";
  enter.textContent = "Reopen Lens";
  const dot = document.createElement("button");
  dot.className = "lens-connection-dot";
  dot.onclick = () => {
    message.hidden = !message.hidden;
    sayIfWordsShow();
  };
  // On the phone the pages leave room for the line while it can be read.
  function sayIfWordsShow() {
    dot.setAttribute("aria-expanded", String(!message.hidden));
    html.toggleAttribute("data-phone-line", !bar.hidden && !message.hidden);
  }
  let unlocking = false;
  let unlockFailed = false;
  unlock.onclick = () => {
    if (unlocking) return;
    unlocking = true;
    unlockFailed = false;
    unlock.disabled = true;
    unlock.textContent = "Unlocking…";
    void performInPlacePasskeyUnlock()
      .then((ok) => {
        if (!ok) {
          unlockFailed = true;
          return;
        }
        const nativeAuth = (window as Window & { lensAuth?: { postMessage(msg: string): void } }).lensAuth;
        if (!(nativeAuth && typeof PublicKeyCredential === "undefined")) {
          retryMobileConnection();
        }
      })
      .catch(() => {
        unlockFailed = true;
      })
      .finally(() => {
        unlocking = false;
        unlock.disabled = false;
        unlock.textContent = "Unlock with passkey";
        render();
      });
  };
  window.addEventListener("lens:auth-unlocked", () => {
    unlockFailed = false;
    retryMobileConnection();
  });
  bar.append(dot, message, unlock, retry, enter);
  document.body.prepend(bar);
  let lastStatus = getMobileConnectionDetail().status;
  let connectedUntil = 0;
  let ticker: ReturnType<typeof setInterval> | undefined;
  let connectedTimer: ReturnType<typeof setTimeout> | undefined;
  function render() {
    const detail = getMobileConnectionDetail();
    const status = detail.status;
    if (status === "connected" && lastStatus !== "connected" && lastStatus !== "connecting") {
      connectedUntil = Date.now() + CONNECTED_NOTICE_MS;
      clearTimeout(connectedTimer);
      connectedTimer = setTimeout(render, CONNECTED_NOTICE_MS);
    }
    lastStatus = status;
    const auth = isMobileAuthRequired();
    const stopped = status === "disconnected";
    const reconnecting = status === "reconnecting";
    const recovered = status === "connected" && Date.now() < connectedUntil;
    const slow = !stopped && phoneLoadsSlowly();
    bar.hidden = !(stopped || reconnecting || recovered || slow);
    bar.dataset.slow = String(slow);
    bar.dataset.state = status;
    bar.dataset.offline = String(detail.offline);
    // The countdown ticks only while it is on screen.
    if (reconnecting && detail.nextRetryAt !== undefined) {
      ticker ??= setInterval(render, 1000);
    } else if (ticker !== undefined) {
      clearInterval(ticker);
      ticker = undefined;
    }
    unlock.hidden = !(stopped && auth);
    retry.hidden = !stopped || auth;
    enter.hidden = !stopped || (auth && !unlockFailed);
    enter.href = auth ? "/login?mode=device&returnTo=%2Flens%2F" : "/lens/";
    enter.textContent = auth ? "Sign in" : "Reopen Lens";
    dot.hidden = stopped;
    message.hidden = !(stopped || reconnecting || recovered || slow);
    sayIfWordsShow();
    const text = auth && stopped
      ? (unlockFailed ? "Passkey unlock failed" : "Session locked")
      : (slow && !detail.offline ? slowLoadingText(detail) : connectionText(detail)) +
        (!recovered && hasInterruptedSend() ? " · Check delivery before resending." : "");
    message.textContent = text;
    dot.title = text;
    dot.setAttribute("aria-label", text);
  }
  subscribeMobileConnection(render);
  subscribePhoneLoading(render);
  const ready = installMobileTransport({ discussions: true });
  render();
  return ready;
}
