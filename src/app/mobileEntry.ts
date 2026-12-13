import {
  getMobileConnectionStatus, hasInterruptedSend, installMobileTransport,
  retryMobileConnection, subscribeMobileConnection,
} from "@/runtime/mobile";
import "@/ui/design/foundations/tokens.css";
import "./mobile.css";
import { installPhoneViewport } from "./phoneViewport";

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
    const sync = () => {
      if (viewport.scale > 1.01) return;
      html.style.setProperty("--mobile-height", viewport.height + "px");
      html.style.setProperty("--mobile-top", viewport.offsetTop + "px");
    };
    sync();
    viewport.addEventListener("resize", sync);
    viewport.addEventListener("scroll", sync);
  }

  const bar = document.createElement("aside");
  bar.className = "lens-connection";
  bar.setAttribute("role", "status");
  const message = document.createElement("span");
  const retry = document.createElement("button");
  retry.textContent = "Retry";
  retry.onclick = retryMobileConnection;
  const enter = document.createElement("a");
  enter.href = "/lens/";
  enter.textContent = "Reopen Lens";
  const dot = document.createElement("button");
  dot.className = "lens-connection-dot";
  dot.onclick = () => {
    message.hidden = !message.hidden;
    dot.setAttribute("aria-expanded", String(!message.hidden));
  };
  bar.append(dot, message, retry, enter);
  document.body.prepend(bar);
  let notice: ReturnType<typeof setTimeout> | undefined;
  function render() {
    const status = getMobileConnectionStatus();
    const stopped = status === "disconnected";
    clearTimeout(notice);
    bar.hidden = !stopped;
    if (status === "reconnecting") {
      notice = setTimeout(() => { bar.hidden = false; }, 2500);
    }
    retry.hidden = enter.hidden = !stopped;
    dot.hidden = stopped;
    message.hidden = !stopped;
    dot.setAttribute("aria-expanded", "false");
    const detail = (stopped ? "Offline" : "Reconnecting") +
      (hasInterruptedSend() ? " · Check delivery before resending." : "");
    message.textContent = detail;
    dot.title = detail;
    dot.setAttribute("aria-label", detail);
  }
  subscribeMobileConnection(render);
  const ready = installMobileTransport();
  render();
  return ready;
}
