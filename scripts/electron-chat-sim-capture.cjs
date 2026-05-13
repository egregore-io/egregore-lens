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

ipcMain.handle("lens:invoke", (_event, command, args) =>
  mockInvoke(command, args || {}),
);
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
  const stream =
    scenario === "long"
      ? buildLongStream()
      : scenario === "running-tools"
        ? buildRunningToolsStream()
        : buildBasicStream();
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
        stream: ${JSON.stringify(stream)},
        inFlight: ${JSON.stringify(scenario === "thinking")}
      }
    }, "*");
    true;
  `);
  await delay(800);
  if (process.env.LENS_CAPTURE_CLICK_POINTS) {
    await clickCanvasPoints(win, process.env.LENS_CAPTURE_CLICK_POINTS);
  }
  await applyScrollTarget(win, scrollTarget, captureSize);
  if (process.env.LENS_CAPTURE_RESIZE_STEPS) {
    await applyResizeSteps(win, process.env.LENS_CAPTURE_RESIZE_STEPS);
  }
  if (process.env.LENS_CAPTURE_SELECT === "1") {
    await simulateCanvasSelection(win, captureSize);
  }
  if (process.env.LENS_CAPTURE_HIT_POINTS) {
    await logCanvasHits(win, process.env.LENS_CAPTURE_HIT_POINTS);
  }
  if (process.env.LENS_CAPTURE_FRAGMENTS === "1") {
    await logCanvasFragments(win);
  }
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

async function clickCanvasPoints(win, encodedPoints) {
  const rect = await win.webContents.executeJavaScript(`
    (() => {
      const rect = document.querySelector('canvas')?.getBoundingClientRect();
      return rect ? { left: rect.left, top: rect.top } : { left: 0, top: 0 };
    })()
  `);
  const points = encodedPoints
    .split(";")
    .map((chunk) => chunk.split(",").map(Number))
    .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y));
  for (const [x, y] of points) {
    const screenX = Math.round(rect.left + x);
    const screenY = Math.round(rect.top + y);
    win.webContents.sendInputEvent({ type: "mouseMove", x: screenX, y: screenY });
    await delay(40);
    win.webContents.sendInputEvent({
      type: "mouseDown",
      x: screenX,
      y: screenY,
      button: "left",
      clickCount: 1,
    });
    await delay(20);
    win.webContents.sendInputEvent({
      type: "mouseUp",
      x: screenX,
      y: screenY,
      button: "left",
      clickCount: 1,
    });
    await delay(220);
  }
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

async function applyResizeSteps(win, encodedSteps) {
  const steps = encodedSteps
    .split(";")
    .map((chunk) => parseCaptureSize(chunk.trim()))
    .filter((size) => Number.isFinite(size.width) && Number.isFinite(size.height));
  for (const size of steps) {
    win.setBounds({ width: size.width, height: size.height });
    await delay(260);
    const state = await win.webContents.executeJavaScript(`
      window.__lensCanvasChatDebug?.getState?.() ?? null
    `);
    if (state) console.log("[capture:resize-state]", JSON.stringify({ requested: size, state }));
  }
}

async function logCanvasFragments(win) {
  const fragments = await win.webContents.executeJavaScript(`
    (() => {
      const layout = window.__lensCanvasChatDebug?.getDocument?.()?.layout;
      const out = [];
      const walk = (node) => {
        if (!node) return;
        if (node.type === "text") {
          for (const line of node.lines ?? []) {
            for (const fragment of line.fragments ?? []) {
              out.push({
                text: fragment.text,
                x: fragment.x,
                y: fragment.y,
                width: fragment.width,
                backgroundX: fragment.backgroundX,
                backgroundY: fragment.backgroundY,
                backgroundWidth: fragment.backgroundWidth,
                backgroundColor: fragment.backgroundColor,
                font: fragment.font,
              });
            }
          }
        }
        for (const child of node.children ?? []) walk(child);
      };
      walk(layout);
      return out;
    })()
  `);
  console.log("[capture:fragments]", JSON.stringify(fragments));
}

async function logCanvasHits(win, encodedPoints) {
  const points = encodedPoints
    .split(";")
    .map((chunk) => chunk.split(",").map(Number))
    .filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y))
    .map(([x, y]) => ({ x, y }));
  const hits = await win.webContents.executeJavaScript(`
    (${JSON.stringify(points)}).map((point) => {
      const hit = window.__lensCanvasChatDebug?.hitTest?.(point.x, point.y);
      return {
        point,
        hit: hit
          ? {
              type: hit.type,
              id: hit.id ?? null,
              role: hit.node?.role ?? null,
              cursor: hit.node?.cursor ?? null,
            }
          : null,
      };
    })
  `);
  console.log("[capture:hits]", JSON.stringify(hits));
}

async function simulateCanvasSelection(win, size) {
  const points = await win.webContents.executeJavaScript(`
    (() => {
      const canvas = document.querySelector('canvas');
      const rect = canvas?.getBoundingClientRect();
      if (!rect) return null;
      const boxes = window.__lensCanvasChatDebug?.getTextBoxes?.() ?? [];
      const target = boxes.find((box) => /Canvas markdown|Hello/.test(box.text)) ?? boxes[0];
      const sample = target
        ? { x: target.x + Math.min(80, Math.max(12, target.width / 4)), y: target.y + Math.min(12, Math.max(2, target.height / 2)) }
        : { x: 100, y: 190 };
      return {
        rect: { left: rect.left, top: rect.top },
        target,
        sample: {
          ...sample,
          hit: (() => {
          const hit = window.__lensCanvasChatDebug?.hitTest?.(sample.x, sample.y);
          return hit
            ? {
                type: hit.type,
                id: hit.id ?? null,
                textOffset: hit.textOffset ?? null,
              }
            : null;
          })(),
        },
      };
    })()
  `);
  const rect = points?.rect ?? { left: 0, top: 0 };
  const sample = points?.sample ?? { x: 100, y: 190, hit: null };
  console.log("[capture:selection-target]", JSON.stringify(points?.target ?? null));
  console.log("[capture:selection-hit]", JSON.stringify(sample));
  const y = Math.round(rect.top + sample.y);
  const startX = Math.round(rect.left + sample.x);
  const endX = Math.min(size.width - 80, startX + 320);
  win.webContents.sendInputEvent({
    type: "mouseDown",
    x: startX,
    y,
    button: "left",
    clickCount: 1,
  });
  await delay(40);
  for (let step = 1; step <= 12; step += 1) {
    win.webContents.sendInputEvent({
      type: "mouseMove",
      x: Math.round(startX + ((endX - startX) * step) / 12),
      y,
      button: "left",
    });
    await delay(16);
  }
  win.webContents.sendInputEvent({
    type: "mouseUp",
    x: endX,
    y,
    button: "left",
    clickCount: 1,
  });
  await delay(80);
  const selected = await win.webContents.executeJavaScript(`
    window.__lensCanvasChatDebug?.getSelectedText?.() ?? ""
  `);
  console.log("[capture:selected-text]", JSON.stringify(selected));
}

function buildBasicStream() {
  return [
    { role: "user", content: "hello" },
    {
      role: "assistant",
      content: [
        "## Canvas markdown check",
        "Hello. This is a simulated assistant reply rendered without the model.",
        "",
        "- **Bold list item** with `inline code`",
        "- Link-shaped text: [react-pretext](https://example.invalid)",
        "",
        "```ts",
        "const renderer = 'canvas';",
        "```",
      ].join("\n"),
    },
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
        `### Assistant response ${index}`,
        `This paragraph is intentionally long enough to wrap across several visual lines so the measured canvas row has to match the rendered pixels exactly. It includes **bold text**, _emphasis_, and \`inline code\`.`,
        "",
        "- The renderer should keep this text highlightable.",
        "- Tool groups should remain clickable.",
        "- Scroll anchors should stay stable near the composer fade.",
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

function buildRunningToolsStream() {
  const stream = [
    { role: "user", content: "go to egregore and explore tell me what you think" },
  ];
  for (let index = 0; index < 8; index += 1) {
    stream.push({
      kind: "tool_call",
      name: "shell_execute",
      params: {
        command: [
          "cd ~/Projects/egregore",
          index % 3 === 0 ? "pwd && git status -sb" : "ls -la",
          index % 4 === 0 ? "cat README.md 2>/dev/null | head -100" : "grep -i egregore README.md pyproject.toml 2>/dev/null",
        ].join(" && "),
      },
      status: index === 7 ? "running" : "done",
      toolCallId: `sim-running-tool-${index}`,
    });
  }
  return stream;
}

function mockInvoke(command, args = {}) {
  if (process.env.LENS_CAPTURE_DEBUG === "1") {
    console.error("[capture:mockInvoke]", command, JSON.stringify(args));
  }
  if (command === "list_providers") {
    return {
      groups: [
        {
          provider: "mock",
          available: true,
          models: [
            {
              id: "mock:claude",
              label: "Claude Code",
              model: "mock",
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
  if (command === "list_profiles") {
    return {
      profiles: [
        {
          id: "mock:claude",
          name: "Claude Code",
          provider: "mock:claude",
          scaffold_profile_id: null,
          scaffolds: [],
          created_at: 0,
          updated_at: 0,
        },
      ],
    };
  }
  if (command === "list_scaffold_profiles") return { profiles: [] };
  if (command === "list_overseer_profiles") return { profiles: [] };
  if (command === "get_active_profile") {
    return {
      profile_id: "mock:claude",
      bundle: mockProfileBundle(),
    };
  }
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
  if (
    command === "init_agent" ||
    command === "get_context" ||
    command === "apply_profile" ||
    command === "load_session" ||
    command === "new_session"
  ) {
    return {
      agent_id: "capture-agent",
      provider: "mock:claude",
      scaffolds: [],
      session_id: args.session_id || "capture-session",
      snapshot: mockSnapshot(),
    };
  }
  return {};
}

function mockSnapshot() {
  return {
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
  };
}

function mockProfileBundle() {
  return {
    id: "mock:claude",
    name: "Claude Code",
    provider: "mock:claude",
    scaffold_profile_id: null,
    instructions: "",
    scaffolds: [],
    scaffold_configs: {},
    call_mode: "call",
    agent_settings: {},
    builtin: true,
    created_at: 0,
    updated_at: 0,
  };
}
