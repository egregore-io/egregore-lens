"use strict";

// Electron main-process IPC seam for the core plugin registry (stored in lens.db via the bridge).
const CHANNELS = {
  snapshot: "lens:plugins-snapshot",
  list: "lens:plugins-list",
  get: "lens:plugins-get",
  enable: "lens:plugins-enable",
  disable: "lens:plugins-disable",
  forProject: "lens:plugins-for-project",
  grantAccess: "lens:plugins-grant-access",
  revokeAccess: "lens:plugins-revoke-access",
  canAccess: "lens:plugins-can-access",
  listGrants: "lens:plugins-list-grants",
  changed: "lens:plugins-changed",
};

function ok(value) {
  return { ok: true, value };
}

function fail(error) {
  return {
    ok: false,
    code: typeof error?.code === "string" ? error.code : typeof error?.kind === "string" ? error.kind : "error",
    message: error instanceof Error ? error.message : String(error),
    details: Array.isArray(error?.details) ? error.details : undefined,
  };
}

/**
 * Attach IPC handlers for the Electron-side plugin registry service and broadcast
 * registry updates to subscribed windows.
 */
function registerPluginRegistryIpc({ ipcMain, getService, broadcast }) {
  let unsubscribe = null;

  async function withService(fn) {
    try {
      const service = await getService();
      if (!unsubscribe && typeof service.subscribe === "function" && typeof broadcast === "function") {
        unsubscribe = service.subscribe((snapshot) => broadcast(CHANNELS.changed, snapshot));
      }
      return ok(await fn(service));
    } catch (error) {
      return fail(error);
    }
  }

  ipcMain.handle(CHANNELS.snapshot, () => withService((s) => s.snapshot()));
  ipcMain.handle(CHANNELS.list, () => withService((s) => s.list()));
  ipcMain.handle(CHANNELS.get, (_e, pluginId) => withService((s) => s.get(String(pluginId ?? ""))));
  ipcMain.handle(CHANNELS.enable, (_e, pluginId, opts) =>
    withService((s) => s.enable(String(pluginId ?? ""), opts)),
  );
  ipcMain.handle(CHANNELS.disable, (_e, pluginId, opts) =>
    withService((s) => s.disable(String(pluginId ?? ""), opts)),
  );
  ipcMain.handle(CHANNELS.forProject, (_e, enabledPlugins) =>
    withService((s) => s.listForProject(Array.isArray(enabledPlugins) ? enabledPlugins : [])),
  );
  ipcMain.handle(CHANNELS.grantAccess, (_e, args) => withService((s) => s.grantAccess(args)));
  ipcMain.handle(CHANNELS.revokeAccess, (_e, args) => withService((s) => s.revokeAccess(args)));
  ipcMain.handle(CHANNELS.canAccess, (_e, args) => withService((s) => s.canAccess(args)));
  ipcMain.handle(CHANNELS.listGrants, (_e, pluginId) =>
    withService((s) => s.listGrants(typeof pluginId === "string" ? pluginId : undefined)),
  );

  return {
    dispose() {
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      for (const ch of Object.values(CHANNELS)) {
        if (ch !== CHANNELS.changed && typeof ipcMain.removeHandler === "function") {
          ipcMain.removeHandler(ch);
        }
      }
    },
  };
}

module.exports = { CHANNELS, registerPluginRegistryIpc };
