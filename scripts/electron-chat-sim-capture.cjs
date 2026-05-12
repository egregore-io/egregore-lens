const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs/promises");
const path = require("node:path");

const rootDir = path.resolve(__dirname, "..");
const targetUrl = process.env.LENS_CAPTURE_URL || "http://127.0.0.1:1458/";
const outPath =
  process.env.LENS_CAPTURE_OUT || path.join(rootDir, "tmp/chat-sim-capture.png");
const scenario = process.env.LENS_CAPTURE_SCENARIO || "basic";
const scrollTarget = process.env.LENS_CAPTURE_SCROLL || "none";
const captureSize = parseCaptureSize(process.env.LENS_CAPTURE_SIZE);

ipcMain.handle("lens:invoke", (_event, command) => mockInvoke(command));
ipcMain.handle("lens:window-command", () => undefined);
ipcMain.handle("lens:open-context-explorer-window", () => undefined);

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: captureSize.width,
    height: captureSize.height,
    backgroundColor: "#0b0b0b",
    webPreferences: {
      preload: path.join(rootDir, "electron", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      offscreen: true,
    },
  });

  win.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    console.error(`[page:${level}] ${sourceId}:${line} ${message}`);
  });

  await win.loadURL(targetUrl);
  await win.webContents.executeJavaScript(`
    localStorage.setItem("lens.experimental.v1", JSON.stringify({
      externalEditorCommand: "",
      chatRenderer: "canvas",
      contextExplorerEnabled: true,
      contextExplorerMaxChars: 24000,
      contextExplorerShowMetadata: true
    }));
    ${
      process.env.LENS_CAPTURE_DEBUG === "1"
        ? 'localStorage.setItem("lens.chatSimDebug", "1");'
        : 'localStorage.removeItem("lens.chatSimDebug");'
    }
    true;
  `);
  await win.reload();
  await delay(500);
  const stream = scenario === "long" ? buildLongStream() : buildBasicStream();
  if (scenario === "long") {
    const replayPath = path.join(
      "/tmp",
      "egregore-lens-chat-sim-long-conversation.json",
    );
    await fs.writeFile(
      replayPath,
      JSON.stringify({ stream }, null, 2),
    );
  }
  await win.webContents.executeJavaScript(`
    window.postMessage({
      type: "lens:chat-sim",
      action: "set",
      payload: {
        stream: ${JSON.stringify(stream)}
      }
    }, "*");
    true;
  `);
  await delay(800);
  await applyScrollTarget(win, scrollTarget, captureSize);
  const debugState = await win.webContents.executeJavaScript(`
    window.__lensCanvasChatDebug?.getState?.() ?? null
  `);
  if (debugState) console.log("[capture:canvas-state]", JSON.stringify(debugState));
  await delay(250);

  const image = await win.capturePage();
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, image.toPNG());
  await app.quit();
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseCaptureSize(value) {
  const match = /^(\d+)x(\d+)$/i.exec(value || "");
  if (!match) return { width: 1440, height: 1000 };
  return {
    width: Math.max(640, Number(match[1])),
    height: Math.max(480, Number(match[2])),
  };
}

async function applyScrollTarget(win, target, size) {
  if (target === "none" || target === "top") return;
  const usedDebugApi = await win.webContents.executeJavaScript(`
    Boolean(window.__lensCanvasChatDebug && window.__lensCanvasChatDebug.scrollTo)
  `);
  if (usedDebugApi) {
    const value = target === "middle" || target === "bottom" ? target : Number(target) || 0;
    await win.webContents.executeJavaScript(`
      window.__lensCanvasChatDebug.scrollTo(${JSON.stringify(value)});
      true;
    `);
    return;
  }
  const wheelCount = target === "middle" ? 14 : target === "bottom" ? 40 : Number(target) || 0;
  for (let index = 0; index < wheelCount; index += 1) {
    win.webContents.sendInputEvent({
      type: "mouseWheel",
      x: Math.floor(size.width * 0.5),
      y: Math.floor(size.height * 0.5),
      deltaY: 900,
      wheelTicksY: -900,
    });
    await delay(16);
  }
}

function buildBasicStream() {
  return [
    { role: "user", content: "hello" },
    { role: "assistant", content: "Hello. This is a simulated assistant reply rendered without the model." },
    {
      kind: "tool_call",
      name: "shell_execute",
      params: { command: "cd ~/tests/react-pretext && pwd && ls -la" },
      status: "done",
    },
    {
      role: "assistant",
      content: "A longer paragraph is here to test line wrapping, row height, scrolling, and whether the transcript stays inside its readable column. The canvas path should not draw this text under bubbles or outside the viewport.",
    },
    {
      role: "user",
      content: "this is a longer user bubble so we can see whether the measured text and the rounded rectangle actually stay together",
    },
  ];
}

function buildLongStream() {
  const stream = [];
  for (let index = 0; index < 90; index += 1) {
    stream.push({
      role: "user",
      content:
        index % 5 === 0
          ? `Long simulated request ${index}: inspect the canvas chat viewport with a message that wraps into multiple lines, then keep the row stable while panels and composer occlusion change.`
          : `simulated user message ${index}`,
    });
    if (index % 3 === 0) {
      stream.push({
        kind: "tool_call",
        name: index % 2 === 0 ? "shell_execute" : "file_manager_read",
        params:
          index % 2 === 0
            ? { command: `cd ~/tests/react-pretext && printf 'row ${index}\\n' && sleep 0` }
            : { path: `/tmp/simulated-${index}.md` },
        status: "done",
      });
    }
    stream.push({
      role: "assistant",
      content: [
        `Assistant response ${index}. This paragraph is intentionally long enough to wrap across several visual lines so the measured canvas row has to match the rendered pixels exactly.`,
        "The renderer should keep this text highlightable, tool groups clickable, and the scroll anchor stable when the viewport is resized or the bottom composer occludes the lower edge.",
        index % 4 === 0
          ? "A second paragraph adds vertical pressure and makes the long-history scenario useful for catching overlap near the composer fade."
          : "",
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
  }
  return stream;
}

function mockInvoke(command) {
  if (command === "list_providers") {
    return {
      groups: [
        {
          id: "mock",
          label: "Mock",
          providers: [
            {
              id: "mock:claude",
              name: "Claude Code",
              model: "mock",
              profile_id: "mock:claude",
              profile_name: "Claude Code",
            },
          ],
        },
      ],
    };
  }
  if (command === "list_scaffolds") return { scaffolds: [] };
  if (command === "list_sessions") return { sessions: [] };
  if (command === "list_projects") return { projects: [] };
  if (command === "get_project_sessions") return { sessions: [] };
  if (command === "list_profiles") return { profiles: [] };
  if (command === "list_scaffold_profiles") return { profiles: [] };
  if (command === "list_overseer_profiles") return { profiles: [] };
  if (command === "get_active_profile") return { profile_id: "mock:claude" };
  if (command === "get_usage_summary") {
    return {
      input: 0,
      output: 0,
      total: 0,
      last_input: 0,
      last_output: 0,
      loaded: 0,
    };
  }
  if (command === "init_agent" || command === "get_context") {
    return {
      agent_id: "capture-agent",
      provider: "mock:claude",
      scaffolds: [],
      session_id: "capture-session",
      snapshot: {
        episode: 0,
        scaffolds: [],
        history: [],
        active: null,
        usage: {
          input: 0,
          output: 0,
          total: 0,
          last_input: 0,
          last_output: 0,
          loaded: 0,
        },
        messages: [],
      },
    };
  }
  return {};
}
