const { contextBridge, ipcRenderer, webUtils } = require("electron");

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
  openPaneWindow(args) {
    return ipcRenderer.invoke("lens:open-pane-window", args || {});
  },
  windowCommand(command) {
    return ipcRenderer.invoke("lens:window-command", command);
  },
  pickFolderPath() {
    return ipcRenderer.invoke("lens:pick-folder-path");
  },
  pickImageFilePath() {
    return ipcRenderer.invoke("lens:pick-image-file-path");
  },
  getUserHomePath() {
    return ipcRenderer.invoke("lens:get-user-home-path");
  },
  getPathForFile(file) {
    return webUtils.getPathForFile(file);
  },
  writeImageAttachment(input) {
    return ipcRenderer.invoke("lens:write-image-attachment", input || {});
  },
  convertFileSrc(filePath) {
    const url = new URL(`file://${filePath}`);
    return url.href;
  },
  readImageDataUrl(filePath, mimeType) {
    return ipcRenderer.invoke("lens:read-image-data-url", filePath, mimeType);
  },
  readToolImageThumbnail(filePath) {
    return ipcRenderer.invoke("lens:read-tool-image-thumbnail", filePath);
  },
});
