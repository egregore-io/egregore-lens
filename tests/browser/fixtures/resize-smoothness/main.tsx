// Real TiledLayout + ChatPanel + LensMessageView fixture with a 400-message chat
// (code blocks, tables, inline pictures, tool steps, markers) for resize/drag/memory tracing.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/features/chat/lens-copilot/styles/lens-copilot.css";
import "../../../../plugins/lens.nexus/ui/nexus.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import * as Appearance from "@/lib/appearance";
import { installLensRuntime, LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { Composer } from "@/ui/features/chat/composer/Composer";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { TiledLayout } from "@/ui/workbench/layout";
import {
  buildChromeContract,
  buildRailContract,
  createUnavailableCapabilities,
  regionChromeForWorkbenchChrome,
} from "@/ui/workbench/contracts";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { buildNexusChatContract } from "../../../../plugins/lens.nexus/ui/chatContract";
import deco from "../../../../src-tauri/src-python/lens/domains/themes/bundled/obsidian-deco/theme.css?raw";

const asked = new URLSearchParams(location.search);
const none = async () => undefined;
Appearance.applyAppearanceSettings({
  ...Appearance.DEFAULT_APPEARANCE,
  themeMode: "dark",
  chatDetail: asked.get("detail") ?? "detailed",
} as never);
const sheet = document.createElement("style");
sheet.textContent = deco + `
  html, body, #root { height: 100%; width: 100%; margin: 0; overflow: hidden; }
  .lens-app-shell { position: relative; height: 100%; width: 100%; display: flex; flex-direction: column; }
  .rs-bench-body { flex: 1; min-height: 0; position: relative; }
  body[data-rs-fixed-chat="true"] [data-lens-copilot-messages] > div {
    width: 780px !important;
    max-width: 780px !important;
    min-width: 780px !important;
  }
`;
document.head.append(sheet);
document.documentElement.dataset.lensTheme = "obsidian-deco";
const runtime = createTestRuntime();
installLensRuntime(runtime);

const MSG_COUNT = Number(asked.get("messages") ?? 400);
const words = "the chat keeps its place while an agent writes and older rows come in above so that nobody loses the line they read during resize ".split(" ");
const text = (seed: number, length: number) => {
  let out = "";
  for (let i = 0; out.length < length; i++) out += words[(seed * 7 + i * 5 + (i >> 3)) % words.length] + " ";
  return out.trim() + ".";
};
const code = (seed: number, lines: number) =>
  "```ts\n" +
  Array.from({ length: lines }, (_, i) => `export const item${seed}_${i} = compute({ index: ${i}, label: "row ${i}" }); // detail ${i}`).join("\n") +
  "\n```";
const svgDataUri = (seed: number) => {
  const hue = (seed * 47) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="420" height="140"><rect width="420" height="140" fill="hsl(${hue},30%,18%)"/><circle cx="80" cy="70" r="38" fill="hsl(${hue},65%,55%)"/><text x="140" y="76" fill="#fff" font-family="sans-serif" font-size="18">Fixture preview #${seed}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
};

function richAnswer(n: number) {
  const kind = n % 7;
  if (kind === 0) return text(n, 160);
  if (kind === 1) return `${text(n, 380)}\n\n- ${text(n, 90)}\n- ${text(n + 2, 110)}\n- \`inline_symbol\` and **marker**`;
  if (kind === 2) return `## Findings ${n}\n\n${text(n, 480)}\n\n${code(n, 20)}\n\n${text(n + 1, 320)}`;
  if (kind === 3) return `${text(n, 200)}\n\n| Metric | Before | After | Delta |\n|---|---|---|---|\n${Array.from({ length: 8 }, (_, i) => `| case_${i} | ${i * 12}ms | ${i * 5}ms | -${i * 7}ms |`).join("\n")}`;
  if (kind === 4) return `${text(n, 240)}\n\n![Preview ${n}](${svgDataUri(n)})\n\n> Marker note: check step ${n} layout stability.`;
  if (kind === 5) return `### Section ${n}\n\n${text(n, 640)}\n\n${code(n, 28)}`;
  return `${text(n, 520)}\n\n1. First step ${n}\n2. Second step ${n + 1}\n3. Third step ${n + 2}`;
}

let clock = new Date(2026, 11, 20, 9, 0).getTime();
function buildChat(name: string) {
  const rows: any[] = [];
  let seq = 0;
  while (rows.length < MSG_COUNT) {
    const n = seq++;
    rows.push({
      author: "Principal",
      authorKind: "human",
      sessionId: name,
      mine: true,
      summary: "",
      presence: "online",
      currentWork: null,
      model: null,
      markdownSettled: true,
      key: `${name}-u-${n}`,
      clientMessageId: `${name}-c${n}`,
      when: (clock += 20_000),
      body: text(n, 70 + (n % 4) * 35),
    });
    if (rows.length >= MSG_COUNT) break;
    if (n % 3 === 1) {
      rows.push({
        author: "Builder",
        authorKind: "claude",
        sessionId: name,
        mine: false,
        summary: "",
        presence: "online",
        currentWork: null,
        model: null,
        markdownSettled: true,
        key: `${name}-tool-${n}`,
        when: (clock += 5_000),
        body: "",
        tool: {
          id: `${name}-t-${n}`,
          name: n % 2 ? "Read" : "Bash",
          args: JSON.stringify(n % 2 ? { file_path: `/src/view-${n}.tsx` } : { command: `npm test -- case-${n}` }),
          result: "output line\n".repeat(160),
          status: "done",
        },
      });
      if (rows.length >= MSG_COUNT) break;
    }
    rows.push({
      author: "Builder",
      authorKind: "claude",
      sessionId: name,
      mine: false,
      summary: "",
      presence: "online",
      currentWork: null,
      model: null,
      markdownSettled: true,
      key: `${name}-a-${n}`,
      when: (clock += 15_000),
      body: richAnswer(n),
    });
  }
  return rows.slice(0, MSG_COUNT);
}

const chatCache = new Map<string, any[]>();
function getChat(name: string) {
  let rows = chatCache.get(name);
  if (!rows) {
    rows = buildChat(name);
    chatCache.set(name, rows);
  }
  return rows;
}
const plane = createChatPlaneContract();
const fixture: any = ((window as any).fixture = {});

function ChatPane({ name }: { name: string }) {
  const [rows, setRows] = useState<any[]>(() => getChat(name));
  const [live, setLive] = useState(false);

  useEffect(() => {
    setRows(getChat(name));
    setLive(false);
  }, [name]);

  fixture.live = setLive;
  fixture.write = (piece: string) =>
    setRows((old) => {
      const last = old.at(-1)!;
      return [...old.slice(0, -1), { ...last, body: last.body + piece, markdownSettled: false }];
    });

  const contract = useMemo(
    () =>
      buildNexusChatContract({
        chatPlane: plane,
        mode: "session",
        target: name,
        operatorName: "Principal",
        rows,
        inFlight: live,
        onSubmit: none,
      } as never) as any,
    [rows, live, name],
  );

  return (
    <ChatPanel
      contract={contract}
      surfaceId={name}
      className="nx-chat-plane nx-session-chat"
      style={{ height: "100%" }}
      topChromeInsetPx={0}
      transcriptPaintKey={name}
      composer={<Composer />}
    />
  );
}

function Workbench() {
  const port = useLayoutPort();
  const [activeChat, setActiveChat] = useState("chat-0");
  const [activeTab, setActiveTab] = useState<"chat" | "page">("chat");
  const primed = useRef(false);

  useEffect(() => {
    if (primed.current) return;
    primed.current = true;
    port.restoreRegion?.("right");
  }, [port]);

  fixture.open = (name: string) => {
    setActiveTab("chat");
    setActiveChat(name);
  };
  fixture.openTab = (tab: "chat" | "page") => setActiveTab(tab);
  fixture.toggleLeft = () =>
    port.state.regions.left.mode === "open" ? port.closeRegion("left") : port.restoreRegion("left");
  fixture.toggleRight = () =>
    port.state.regions.right.mode === "open" ? port.closeRegion("right") : port.restoreRegion("right");
  fixture.splitMain = () => {
    const mainLeaf = port.state.regions.main.tree;
    if (mainLeaf && mainLeaf.type === "leaf") {
      port.splitSurface(mainLeaf.surfaceId, "row", {
        kind: "chat",
        sessionId: "chat-side",
        title: "Side Chat",
        regionAffinity: "main",
      } as any);
    }
  };
  fixture.setFixedChatWidth = (on: boolean) => {
    if (on) document.body.dataset.rsFixedChat = "true";
    else delete document.body.dataset.rsFixedChat;
  };
  fixture.layoutState = () => port.state;

  const chrome = useMemo(() => buildChromeContract({ layout: port.state }), [port.state]);
  const railContract = useMemo(
    () =>
      buildRailContract({
        id: "left",
        label: "Resize rail",
        composition: {
          kind: "single",
          pane: {
            surfaceId: "resize-rail",
            title: "Chats",
          },
          paneChrome: "none",
          backdrop: "full-rail",
        },
        header: chrome.header,
        regionChrome: regionChromeForWorkbenchChrome(chrome, "left"),
        capabilities: createUnavailableCapabilities("resize fixture"),
      }),
    [chrome],
  );

  const mainTreeType = port.state.regions?.main?.tree?.type;
  const renderSurface = useCallback(
    (surface: SurfaceInstance) => {
      if (surface.kind === "chat" || surface.id === mainTreeType) {
        return activeTab === "page" ? (
          <div style={{ padding: 24, overflow: "auto", height: "100%" }}>
            <h1>Synthetic Page View</h1>
            {Array.from({ length: 60 }, (_, i) => (
              <p key={i}>{text(i, 120)}</p>
            ))}
          </div>
        ) : (
          <ChatPane name={surface.sessionId || activeChat} />
        );
      }
      return (
        <div style={{ padding: 12, height: "100%", overflow: "auto", borderLeft: "1px solid var(--lens-border-subtle)" }}>
          <strong>{surface.title || surface.kind}</strong>
          {Array.from({ length: 40 }, (_, i) => (
            <div key={i} style={{ padding: "4px 0", fontSize: 12 }}>{text(i, 64)}</div>
          ))}
        </div>
      );
    },
    [activeChat, activeTab, mainTreeType],
  );

  return (
    <div className="lens-app-shell">
      <header className="lens-app-header" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "0 12px" }}>
        <span style={{ fontSize: 12, opacity: 0.8 }}>Left rail width: var(--rail-panel-width-px)</span>
        <span style={{ fontSize: 12, opacity: 0.8 }}>Right rail width: var(--side-panel-width-px)</span>
      </header>
      <div className="rs-bench-body" style={{ paddingTop: "var(--lens-header-height, 44px)" }}>
        <TiledLayout
          port={port}
          renderSurface={(surface) => {
            const isMain = surface.regionAffinity === "main" || surface.id.includes("chat") || surface.kind === "home";
            if (isMain) {
              return activeTab === "page" ? (
                <div style={{ padding: 24, overflow: "auto", height: "100%" }}>
                  <h1>Synthetic Page View</h1>
                  {Array.from({ length: 60 }, (_, i) => (
                    <p key={i}>{text(i, 120)}</p>
                  ))}
                </div>
              ) : (
                <ChatPane name={surface.sessionId || activeChat} />
              );
            }
            return renderSurface(surface);
          }}
          railContract={railContract}
          renderRailPane={() => (
            <div style={{ padding: 8, overflow: "auto", height: "100%" }}>
              {Array.from({ length: 80 }, (_, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => fixture.open(`chat-${i % 10}`)}
                  style={{ display: "block", width: "100%", textAlign: "left", padding: "4px 6px", fontSize: 12 }}
                >
                  Chat {i} — {text(i, 22)}
                </button>
              ))}
            </div>
          )}
        />
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <LensRuntimeProvider runtime={runtime}>
    <WorkbenchEngineProvider>
      <LayoutStoreProvider>
        <Workbench />
      </LayoutStoreProvider>
    </WorkbenchEngineProvider>
  </LensRuntimeProvider>,
);
