import type { ReactNode } from "react";
import { PARTS } from "./drawingStory";
import { Bot, Cable, Check, Cloud, Database, DoorOpen, FileText, Key, List, Monitor, Plug, RadioTower, Repeat, Smartphone, SquareTerminal, Clock, Split, Waves } from "lucide-react";
import { ElectronMark } from "./ElectronMark";
import { ProductMark } from "./marks";
import { FLOWS, type FlowStep } from "./messageFlow";
import { colouredCode } from "./colouredCode";

const S = (Icon: typeof Bot) => <Icon size={26} strokeWidth={1.5} />;
/** `step`: the step of "Follow a message" that shows its code. */
export type Inner = { id: string; name: string; note: string; sign: ReactNode; says: string; file: string; step?: string; tone?: string };
export type Group = { id: string; name: string; note: string; sign: ReactNode; tone: string; says: string; parts: Inner[] };
type Bare = Omit<Inner, "name" | "note" | "says">;
const BARE: (Omit<Group, "name" | "note" | "says" | "parts"> & { parts: Bare[] })[] = [
  { id: "lens", tone: "", sign: <ProductMark of="lens" kind="small" />,
    parts: [
      { id: "window", sign: S(Monitor), step: "preload", file: "electron/preload.cjs" },
      { id: "list", sign: S(List), step: "allow", file: "electron/bridgeLiveHost.cjs" },
      { id: "main", sign: <ElectronMark size={28} />, file: "electron/main.cjs" },
      { id: "key", sign: S(Key), step: "sign", file: "src/host/bridgeLive.ts" },
      { id: "host", sign: S(Split), file: "src/host/main.ts" },
      { id: "python", sign: S(SquareTerminal), file: "src-tauri/src-python/lens" },
      { id: "line", sign: S(Cable), step: "frame", file: "src/host/bridgeLive.ts" }] },
  { id: "bridge", tone: "plugin", sign: S(Plug),
    parts: [
      { id: "sock", sign: S(Cable), file: "plugins/nexus-lens/src/socket_server.rs", step: "fan" },
      { id: "lanes", sign: S(Split), step: "lane", file: "plugins/nexus-lens/src/socket_server.rs" },
      { id: "pass", sign: S(Repeat), step: "forward", file: "plugins/nexus-lens/src/socket_server.rs" },
      { id: "wal", sign: S(FileText), step: "append", tone: "kept", file: "plugins/nexus-lens/src/live_wal.rs" },
      { id: "live", sign: S(Waves), step: "append", file: "plugins/nexus-lens/src/live_stream.rs" },
      { id: "db", sign: S(Database), tone: "kept", file: "plugins/nexus-lens/src/database.rs" }] },
  { id: "daemon", tone: "nexus", sign: <ProductMark of="nexus" kind="small" />,
    parts: [
      { id: "check", sign: S(Check), step: "verify", file: "daemon/daemon_ipc/live_command.rs" },
      { id: "once", sign: S(Repeat), step: "once", file: "daemon/operator_proof.rs" },
      { id: "store", sign: S(Database), step: "queue", tone: "kept", file: "daemon/daemon_ipc.rs" },
      { id: "route", sign: S(Split), file: "daemon/routing_turn_exec.rs" },
      { id: "hub", sign: S(Waves), step: "publish", file: "daemon/core_events.rs" },
      { id: "pact", sign: S(FileText), step: "recorded", tone: "kept", file: "daemon/core_events.rs" },
      { id: "plugins", sign: S(Plug), tone: "plugin", file: "daemon/plugin_runtime.rs" },
      { id: "jobs", sign: S(Clock), file: "daemon/jobs.rs" }] },
  { id: "agents", tone: "agent", sign: S(Bot),
    parts: [
      { id: "acp", sign: S(Cable), file: "nexus-agent/src/adapter/engine.rs" },
      { id: "adapter", sign: S(Plug), file: "harness/claude/src/harness.rs" },
      { id: "programs", sign: S(Bot), tone: "agent", step: "prompt", file: "nexus-contracts/src/ports.rs" },
      { id: "mux", sign: S(SquareTerminal), file: "nexus-mux/src/lib.rs" },
      { id: "server", sign: S(Cable), file: "harness/codex/src/app_server" },
      { id: "reader", sign: S(FileText), step: "emit", file: "harness/claude/src/native" }] },
  { id: "outside", tone: "outside", sign: S(Cloud),
    parts: [
      { id: "gateway", sign: S(DoorOpen), tone: "plugin", file: "gateway/src/server" },
      { id: "relay", sign: S(RadioTower), file: "gateway/src/server/remote/tunnelRelay.ts" },
      { id: "phone", sign: S(Smartphone), file: "electron/mobileServer.cjs" },
      { id: "far", sign: S(Monitor), file: "gateway/src/server/peer" }] },
];
/** Name, note and explanation of every part stand together in the texts of the drawing. */
const GROUPS: Group[] = BARE.map(group => ({ ...group, ...PARTS[group.id], parts: group.parts.map(part => ({ ...part, ...PARTS[part.id] })) }));
export const groupOf = (id: string) => GROUPS.find(group => group.id === id)!;
const STEPS = FLOWS.flatMap(flow => flow.steps);
export const stepOf = (part: Inner): FlowStep | undefined => STEPS.find(step => step.id === part.step);

/** What a part does, why, and its real lines. */
export function Detail({ group, part }: { group: Group; part: Inner | null }) {
  const step = part && stepOf(part);
  return <div className="kb-detail" key={part?.id ?? group.id}><div><p className="kb-where">{group.name}</p><h3>{part?.name ?? group.name}</h3><p>{part?.says ?? group.says}</p></div>
    {part && <figure className="kb-code"><div className="kb-code-head"><span>{step?.file ?? part.file}{step && <b>{step.fn}</b>}</span></div>{step?.code ? <pre>{colouredCode("a.ts", step.code)}</pre> : <pre>{"Start reading here."}</pre>}</figure>}</div>;
}
