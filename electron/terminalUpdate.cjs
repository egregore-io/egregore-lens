"use strict";

// Command-line arguments can request a dialog, never consent to an install.
function terminalUpdateMode(argv) {
  if (argv.includes("--nexus-update-check")) return "check";
  if (argv.includes("--nexus-update")) return "update";
  return null;
}

function terminalUpdater(updater, dialog) {
  let active = false;
  const show = (message, options = {}) =>
    dialog.showMessageBox({ title: "Egregore Lens and Nexus", message, ...options });
  async function approved(message, detail) {
    const { response } = await show(message, {
      detail, buttons: ["Cancel", "Install and restart"], defaultId: 0, cancelId: 0,
    });
    return response === 1;
  }

  return async function request(mode) {
    if (active) return;
    active = true;
    try {
      const status = await updater.checkForUpdates();
      if (status.status === "failed") throw new Error(status.error);
      if (status.status === "up_to_date") {
        return await show("Lens " + status.currentVersion + " and its bundled Nexus are up to date.");
      }
      if (!["ready", "available"].includes(status.status)) {
        return await show("An update is already in progress.");
      }
      const version = status.available.version;
      const message = "Lens " + version + " is available with its matching Nexus.";
      if (mode !== "update") return await show(message);
      if (!await approved(message, "This will update both programs and restart Lens.")) return;

      const ready = status.status === "ready" ? updater.getStatus() : await updater.downloadAndVerifyUpdate();
      if (ready.status !== "ready" || ready.available?.version !== version) {
        throw new Error(ready.error || "The update changed. Please check again.");
      }
      let result = await updater.installReadyUpdate({ force: false });
      if (result.needsConfirmation) {
        const warning = result.reason === "agents_working"
          ? "Agents are still working."
          : "Lens could not check whether agents are working.";
        if (!await approved(warning, "Updating now can interrupt their work.")) return;
        const current = updater.getStatus();
        if (current.status !== "ready" || current.available?.version !== version) {
          throw new Error("The update changed. Please check again.");
        }
        result = await updater.installReadyUpdate({ force: true });
      }
      if (!result.ok) throw new Error(result.error || "Could not install the update.");
    } catch (error) {
      await show("Could not update Lens and Nexus.", { type: "error", detail: error.message });
    } finally {
      active = false;
    }
  };
}

module.exports = { terminalUpdateMode, terminalUpdater };
