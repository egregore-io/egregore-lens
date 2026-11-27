// Native capture fixture: product provider, terminal pane and real Ghostty/WTerm engine.
// The bridge replays a recorded, sanitized screen through the real Python UDS adapter.
import React from "react";
import { createRoot } from "react-dom/client";
import { TerminalPane } from "@/ui/terminal/TerminalPane";
import { clearTerminalSessionsForTest } from "@/ui/terminal/terminalSessionRegistry";
import { registerTerminalProvider } from "@/ui/terminal/provider/terminalProviderRegistry";
import { createNexusTerminalProvider } from "../../../../plugins/lens.nexus/ui/terminalProvider";
import type { Unsubscribe } from "../../../../plugins/lens.nexus/ui/plugin-api";
import type { WorkbenchPane } from "@/ui/workbench/protocol";

declare global {
  interface Window {
    firstPaintBridge: {
      invoke<T = unknown>(verb: string, args?: object): Promise<T>;
      onTerminal(handler: (frame: unknown) => void): () => void;
    };
    firstPaintFixture: { text(): string; texts(): string[]; mountSecond(): void; close(): Promise<unknown> };
  }
}
const bridge = window.firstPaintBridge;
registerTerminalProvider("lens.plugins.nexus.terminal", createNexusTerminalProvider({
  backend: bridge,
  events: { on: (_stream, handler) => {
    const off = bridge.onTerminal(handler) as Unsubscribe;
    off.ready = Promise.resolve();
    return off;
  } },
}));
let mountSecond: (() => void) | undefined;
window.firstPaintFixture = {
  texts: () => [...document.querySelectorAll(".terminal-pane")].map(pane => [...pane.querySelectorAll(".term-row:not(.term-scrollback-row)")].map(row => row.textContent ?? "").join("\n")),
  mountSecond: () => mountSecond?.(),
  text: () => [...document.querySelectorAll(".term-row:not(.term-scrollback-row)")].map(row => row.textContent ?? "").join("\n"),
  async close() { clearTerminalSessionsForTest(); return bridge.invoke("stats"); },
};
const pane = {
  id: "first-paint-fixture", slot: "main", chrome: "main", kind: "terminal", title: "Recorded terminal",
  active: true, terminalBinding: { endpoint: {
    providerId: "lens.plugins.nexus.terminal", endpointId: 'session:["http://private-fixture","a_private_fixture","s_private_fixture"]', writable: false, resizePty: false,
  } },
} satisfies WorkbenchPane;
function Fixture() {
  const [second, setSecond] = React.useState(false);
  mountSecond = () => setSecond(true);
  return <><TerminalPane key="first" pane={pane} />{second ? <TerminalPane key="second" pane={{...pane,id:"late-first-paint-fixture"}} /> : null}</>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
