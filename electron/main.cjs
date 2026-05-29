const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const rootDir = path.resolve(__dirname, "..");
const devUrl = process.env.VITE_DEV_SERVER_URL || "http://localhost:1421";
const isDev = process.env.NODE_ENV !== "production";
const maxBridgeLineChars = Number(process.env.LENS_ELECTRON_MAX_LINE_CHARS || 32_000_000);

class PythonBridge {
  constructor() {
    this.nextId = 1;
    this.pending = new Map();
    this.child = null;
  }

  start() {
    if (this.child) return;
    const python = resolvePython();
    const env = {
      ...process.env,
      PYTHONPATH: [
        path.join(rootDir, "src-tauri", "src-python"),
        process.env.PYTHONPATH || "",
      ]
        .filter(Boolean)
        .join(path.delimiter),
    };
    this.child = spawn(
      python,
      ["-m", "lens.electron_bridge"],
      {
        cwd: rootDir,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const stdout = readline.createInterface({ input: this.child.stdout });
    stdout.on("line", (line) => this.#handleLine(line));
    this.child.stderr.on("data", (chunk) => {
      process.stderr.write(`[lens-python] ${chunk}`);
    });
    this.child.on("exit", (code, signal) => {
      for (const { reject } of this.pending.values()) {
        reject(new Error(`Python bridge exited (${code ?? signal})`));
      }
      this.pending.clear();
      this.child = null;
    });
    this.child.on("error", (error) => {
      process.stderr.write(`[lens-python] failed to start bridge: ${error.message}\n`);
      for (const { reject } of this.pending.values()) reject(error);
      this.pending.clear();
      this.child = null;
    });
  }

  stop() {
    if (!this.child) return;
    this.child.kill();
    this.child = null;
  }

  invoke(command, args) {
    this.start();
    const id = this.nextId++;
    const payload = JSON.stringify({ type: "invoke", id, command, args });
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${payload}\n`, "utf8", (error) => {
        if (!error) return;
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  #handleLine(line) {
    if (line.length > maxBridgeLineChars) {
      const error = new Error(
        `Python bridge produced an oversized transport line (${line.length} chars > ${maxBridgeLineChars})`,
      );
      process.stderr.write(
        `[lens-python] ${error.message}; resetting pending invokes\n`,
      );
      for (const { reject } of this.pending.values()) reject(error);
      this.pending.clear();
      return;
    }
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write(`[lens-python] ${line}\n`);
      return;
    }
    if (message.type === "response") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new Error(message.error || "Python bridge error"));
      return;
    }
    if (message.type === "event") {
      for (const win of BrowserWindow.getAllWindows()) {
        sendToWindow(win, "lens:event", {
          event: message.event,
          payload: message.payload,
        });
      }
    }
  }
}

const bridge = new PythonBridge();

function sendToWindow(win, channel, payload) {
  if (!win || win.isDestroyed()) return;
  const contents = win.webContents;
  if (!contents || contents.isDestroyed()) return;
  try {
    contents.send(channel, payload);
  } catch (error) {
    const message = error && typeof error.message === "string"
      ? error.message
      : String(error);
    if (message.includes("Render frame was disposed")) return;
    process.stderr.write(`[electron] failed to send ${channel}: ${message}\n`);
  }
}

function resolvePython() {
  const candidates = [
    process.env.LENS_PYTHON,
    process.env.VIRTUAL_ENV ? path.join(process.env.VIRTUAL_ENV, "bin", "python") : null,
    path.join(rootDir, ".venv", "bin", "python"),
    "python3",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === "python3" || fs.existsSync(candidate)) return candidate;
  }
  return "python3";
}

function loadAppWindow(win, routeSearch = "") {
  if (isDev) {
    win.loadURL(`${devUrl}${routeSearch}`);
  } else {
    const query = routeSearch.startsWith("?")
      ? Object.fromEntries(new URLSearchParams(routeSearch.slice(1)))
      : undefined;
    win.loadFile(path.join(rootDir, "dist", "index.html"), { query });
  }
}

function createWindow() {
  const win = new BrowserWindow({
    title: "Egregore Lens",
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    backgroundColor: "#111111",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  loadAppWindow(win);
}

function createContextExplorerWindow() {
  const existing = BrowserWindow.getAllWindows().find(
    (win) => !win.isDestroyed() && win.__lensRole === "context-explorer",
  );
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return;
  }

  const win = new BrowserWindow({
    title: "Context Explorer",
    width: 1180,
    height: 760,
    minWidth: 860,
    minHeight: 560,
    frame: true,
    backgroundColor: "#0b0b0b",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.__lensRole = "context-explorer";
  loadAppWindow(win, "?lensWindow=context_explorer");
}

ipcMain.handle("lens:invoke", (_event, command, args) => {
  return bridge.invoke(command, args || {});
});

ipcMain.handle("lens:window-command", (event, command) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return;
  if (command === "minimize") win.minimize();
  if (command === "maximize") {
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  }
  if (command === "close") win.close();
});

ipcMain.handle("lens:open-context-explorer-window", () => {
  createContextExplorerWindow();
});

ipcMain.handle("lens:pick-folder-path", async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win ?? undefined, {
    title: "Choose folder",
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0] || null;
});

app.whenReady().then(() => {
  bridge.start();
  createWindow();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on("before-quit", () => {
  bridge.stop();
});
