const { contextBridge, ipcRenderer } = require("electron");

ipcRenderer.setMaxListeners(100);

contextBridge.exposeInMainWorld("lensElectron", {
  invoke(command, args) {
    return ipcRenderer.invoke("lens:invoke", command, args || {});
  },
  on(event, handler) {
    const wrapped = (_ipcEvent, message) => {
      if (message.event === event) handler(message.payload);
    };
    ipcRenderer.on("lens:event", wrapped);
    return () => ipcRenderer.removeListener("lens:event", wrapped);
  },
  windowCommand(command) {
    return ipcRenderer.invoke("lens:window-command", command);
  },
  openContextExplorerWindow() {
    return ipcRenderer.invoke("lens:open-context-explorer-window");
  },
  pickFolderPath() {
    return ipcRenderer.invoke("lens:pick-folder-path");
  },
  convertFileSrc(filePath) {
    const url = new URL(`file://${filePath}`);
    return url.href;
  },
});
