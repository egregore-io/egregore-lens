// A long chat in the real panel, with older rows that come in pages and an answer that grows.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/features/chat/lens-copilot/styles/lens-copilot.css";
import "../../../../plugins/lens.nexus/ui/nexus.css";
import { useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import * as Appearance from "@/lib/appearance";
import { installLensRuntime, LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { Composer } from "@/ui/features/chat/composer/Composer";
import { useFreePlace } from "@/ui/extensions/projects-dashboard/useFreePlace";
import { buildNexusChatContract } from "../../../../plugins/lens.nexus/ui/chatContract";
import deco from "../../../../src-tauri/src-python/lens/domains/themes/bundled/obsidian-deco/theme.css?raw";

const asked = new URLSearchParams(location.search);
const none = async () => undefined;
Appearance.applyAppearanceSettings({ ...Appearance.DEFAULT_APPEARANCE, themeMode: "dark", chatDetail: asked.get("detail") ?? "detailed" } as never);
const sheet = document.createElement("style");
sheet.textContent = deco;
document.head.append(sheet);
document.documentElement.dataset.lensTheme = "obsidian-deco";
const runtime = createTestRuntime();
installLensRuntime(runtime);

const TURNS = Number(asked.get("turns") ?? 300);
const HELD = Number(asked.get("held") ?? 300);
const PAGE = Number(asked.get("page") ?? 200);
const words = "the chat keeps its place while an agent writes and older rows come in above so that nobody loses the line they read ".split(" ");
const text = (seed: number, length: number) => { let out = ""; for (let i = 0; out.length < length; i++) out += words[(seed * 7 + i * 5 + (i >> 3)) % words.length] + " "; return out.trim() + "."; };
const code = (seed: number, lines: number) => "```ts\n" + Array.from({ length: lines }, (_, i) => `export const value${seed}_${i} = compute({ index: ${i}, label: "row ${i}" }, options); // line ${i}`).join("\n") + "\n```";
const answer = (n: number) => {
  const kind = n % 6;
  if (kind === 0) return text(n, 90);
  if (kind === 1) return `${text(n, 420)}\n\n${text(n + 1, 300)}\n\n- ${text(n, 80)}\n- ${text(n + 2, 120)}\n- \`one\` and **two**`;
  if (kind === 2) return `## What was found\n\n${text(n, 600)}\n\n${code(n, 24)}\n\n${text(n + 3, 700)}\n\n${code(n + 1, 12)}`;
  if (kind === 3) return `${text(n, 260)}\n\n| name | before | after |\n|---|---|---|\n${Array.from({ length: 9 }, (_, i) => `| row ${i} | ${i * n} | ${i + n} |`).join("\n")}`;
  if (kind === 4) return Array.from({ length: 9 }, (_, i) => `### Part ${i + 1}\n\n${text(n + i, 480)}\n\n1. ${text(i, 70)}\n2. ${text(i + 1, 90)}`).join("\n\n") + "\n\n" + code(n, 40);
  return `${text(n, 1500)}\n\n> ${text(n, 200)}\n\n${text(n + 9, 900)}`;
};
let clock = new Date(2026, 5, 24, 8, 0).getTime();
function chat(name: string) {
  let count = 0;
  const row = (body: string, more = {}) => ({ author: "Builder", authorKind: "claude", sessionId: name, mine: false, summary: "", presence: "online", currentWork: null, model: null, markdownSettled: true, key: `${name}-${++count}`, when: (clock += 40_000), body, ...more });
  const rows: any[] = [];
  for (let n = 0; n < TURNS; n++) {
    rows.push(row(n % 9 === 4 ? text(n, 500) : text(n, 40 + (n % 5) * 30), { mine: true, author: "Principal", authorKind: "human", clientMessageId: `${name}-c${n}` }));
    const tools = [0, 1, 5, 0, 3][n % 5]!;
    if (tools > 1) rows.push(row(text(n, 120)));
    for (let t = 0; t < tools; t++) rows.push(row("", { tool: { id: `${name}-t${n}-${t}`, name: t % 2 ? "Read" : "Bash", args: JSON.stringify(t % 2 ? { file_path: `/work/page${n}.ts` } : { command: `npm test -- part${n}` }), result: "ok ".repeat(300), status: "done" } }));
    rows.push(row(answer(n)));
  }
  return rows;
}
const chats: Record<string, any[]> = { river: chat("river"), lake: chat("lake") };
const plane = createChatPlaneContract();

function Floating() {
  const ref = useRef<HTMLButtonElement>(null);
  useFreePlace(ref, true);
  return <button ref={ref} type="button" style={{ position: "fixed", right: 10, bottom: 10, width: 110, height: 28, zIndex: 50 }}>Needs you</button>;
}

function Chat({ name }: { name: string }) {
  const [held, setHeld] = useState(() => Math.min(HELD, chats[name]!.length));
  const [loading, setLoading] = useState(false);
  const [all, setAll] = useState(chats[name]!);
  const [live, setLive] = useState(false);
  fixture.live = setLive;
  fixture.write = (piece: string) => setAll((old) => { const last = old.at(-1)!; return [...old.slice(0, -1), { ...last, body: last.body + piece, markdownSettled: false }]; });
  fixture.add = (more: any) => setAll((old) => [...old, { ...old.at(-1)!, key: `more-${old.length}`, when: (clock += 1000), body: "", ...more }]);
  const rows = useMemo(() => all.slice(Math.max(0, all.length - held)), [all, held]);
  const contract = useMemo(() => {
    const made = buildNexusChatContract({ chatPlane: plane, mode: "session", target: name, operatorName: "Principal", rows, inFlight: live, onSubmit: none } as never) as any;
    const pagination = { hasBefore: held < all.length, loadingBefore: loading, loadBefore: async () => {
      setLoading(true);
      await new Promise((done) => setTimeout(done, 120));
      setHeld((old) => Math.min(all.length, old + PAGE));
      setLoading(false);
    } };
    return { ...made, core: { ...made.core, transcript: { ...made.core.transcript, pagination } } };
  }, [rows, live, loading, held, all.length, name]);
  return <ChatPanel contract={contract} surfaceId={name} className="nx-chat-plane nx-session-chat" style={{ height: "100%" }} topChromeInsetPx={0}
    transcriptPaintKey={name} composer={<Composer />} />;
}
const fixture: any = ((window as any).fixture = {});
function Page() {
  const [name, setName] = useState<string | null>(null);
  fixture.open = setName;
  return <div className="lens-tiled-root" style={{ display: "flex", height: "100%" }}>
    <div className="lens-tiled-main" style={{ flex: 1, minWidth: 0, height: "100%", position: "relative" }}>{name ? <Chat key={name} name={name} /> : null}</div>
    <div style={{ width: 300, overflowY: "auto" }}>{Array.from({ length: 60 }, (_, i) => <button key={i} type="button" style={{ display: "block", width: "100%" }}>{text(i, 20)}</button>)}</div>
    <Floating />
  </div>;
}
document.body.style.cssText = "margin:0;background:var(--lens-bg-primary);color:var(--lens-text-primary);font-family:var(--lens-font-ui)";
createRoot(document.getElementById("root")!).render(<LensRuntimeProvider runtime={runtime}><Page /></LensRuntimeProvider>);
