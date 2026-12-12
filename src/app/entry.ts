import "./layer-order.css";

async function boot() {
  // Runtime capabilities are determined while importing App. A renderer with
  // native IPC never switches transport based on its URL.
  if (/^https?:$/.test(location.protocol) && location.pathname.startsWith("/lens/") &&
      !window.lensElectron && !("__TAURI_INTERNALS__" in window)) {
    const { connectWorkbench } = await import("./mobileEntry");
    await connectWorkbench();
  }
  await import("./main");
}

void boot().catch(error => {
  const message = document.querySelector("[data-lens-boot]:not([hidden]) span");
  if (!message) throw error;
  message.textContent = "Lens couldn’t load.";
  console.error("Lens startup failed", error);
});
