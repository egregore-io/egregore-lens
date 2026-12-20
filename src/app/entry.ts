import "./layer-order.css";
import { registerPhoneAssets, startPhoneApp } from "./phoneBoot";
import { installChunkRecovery } from "@/lib/chunkRecovery";

if (typeof window !== "undefined" && typeof performance !== "undefined") {
  (window as typeof window & { __lensEntryStartMs?: number }).__lensEntryStartMs = performance.now();
}

async function boot() {
  // Runtime capabilities are determined while importing App. A renderer with
  // native IPC never switches transport based on its URL.
  if (/^https?:$/.test(location.protocol) && location.pathname.startsWith("/lens/") &&
      !window.lensElectron && !("__TAURI_INTERNALS__" in window)) {
    installChunkRecovery();
    registerPhoneAssets();
    const { connectWorkbench, tracePhoneBoot } = await import("./mobileEntry");
    await connectWorkbench();
    await startPhoneApp(() => import("./main"), tracePhoneBoot);
    return;
  }
  await import("./main");
}

void boot().catch(error => {
  const message = document.querySelector("[data-lens-boot]:not([hidden]) span");
  if (!message) throw error;
  message.textContent = "Lens couldn’t load.";
  console.error("Lens startup failed", error);
});
