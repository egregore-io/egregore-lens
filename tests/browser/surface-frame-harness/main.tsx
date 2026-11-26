// Layout harness for the surface frame (docs/contracts/surface-frame.md):
// the REAL frame, row, action list and the four adopters' REAL header
// declarations, each in every placement, at the width given by ?width=.
// Built and driven by tests/browser/surface-frame-layout.mjs.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/../plugins/lens.nexus/ui/nexus.css";
import "@/ui/extensions/action-board/action-board.css";
import "@/ui/features/explorer/ExplorerSurface.css";
import { useMemo } from "react";
import { createRoot } from "react-dom/client";
import { Hash } from "lucide-react";
import { Identicon } from "@/ui/design/primitives";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { WorkbenchEngineProvider } from "@/stores/workbench/engine";
import { LayoutStoreProvider, useLayoutPort } from "@/stores/workbench/layout";
import { createDefaultLayout } from "@/ui/workbench/protocol";
import { SurfaceFrameHeaderSeat } from "@/ui/workbench/frame/SurfaceFrameHeaderSeat";
import { SurfaceFrame } from "@/ui/workbench/frame/SurfaceFrame";
import {
  useSurfaceHeader,
  type SurfaceHeaderDeclaration,
  type SurfacePlacement,
} from "@/ui/workbench/frame/surfaceHeader";
import type { SurfaceFrameActionId } from "@/ui/workbench/frame/surfaceFrameActions";
import { buildLaneHeader, LaneDetailsCard } from "@/../plugins/lens.nexus/ui/laneHeader";
import { ticketHeaderDeclaration } from "@/ui/extensions/action-board/actionBoardTicketHeader";
import { fileFrameDeclaration } from "@/ui/features/explorer/fileFrameHeader";
import type { ActionItem } from "@/ui/extensions/action-board/actionBoardModel";

const width = Number(new URLSearchParams(location.search).get("width") ?? "630");
const ALL: SurfaceFrameActionId[] = ["expand", "split-right", "split-down", "move-to-main", "pop-out", "pop-out-window", "copy-link", "keep-open", "close", "close-others"];
const handlers = Object.fromEntries(ALL.map((id) => [id, () => { document.body.dataset.ran = id; }]));

const folder = "/home/developer/.nexus/agents/a_s_0123456777b3191ca1fbe08d84b9d3eb/sessions/s_01234567744e4586d3846f789d0966f3";

function laneDecl(): SurfaceHeaderDeclaration {
  const member = { agentId: "a_triage", name: "triage", sessionId: "s_be8bb634", agent: "claude", role: null, presence: "online", currentWork: null };
  return buildLaneHeader({
    member,
    runtime: { agentId: "a_triage", runtimeId: "s_be8bb634", presence: "online", harness: "claude", transport: "pty", cwd: folder, model: "claude-fable-5-2" },
    turnActive: true,
    workingSince: Date.now() - 125_000,
    now: Date.now(),
    face: "chat",
    setFace: () => {},
    onInterrupt: () => {},
    avatarSeed: "triage",
    card: <LaneDetailsCard name="triage" avatarSeed="triage" harness="Claude Code" headed state="working 2m" model="claude-fable-5-2" folder={folder} session="s_01234567744e4586d3846f789d0966f3" />,
  });
}

function ticketDecl(): SurfaceHeaderDeclaration {
  const task = {
    id: "t156", ref: "T-156", title: "Direct chat prompt dispatch latency and busy-agent 30s -32011 hang",
    status: "in_review", priority: "urgent", assignee: { type: "agent", id: "nimbus" }, egregoreProjectId: "",
  } as unknown as ActionItem;
  return ticketHeaderDeclaration({ task, onEdit: () => {}, popOut: () => {}, keepOpen: { kept: false, onToggle: () => {} } });
}

function fileDecl(): SurfaceHeaderDeclaration {
  return fileFrameDeclaration({
    path: "/home/developer/Projects/egregore-project/egregore-lens/internal/research/2026-11-25-surface-architecture-review.md",
    editing: true, dirty: true, busy: false, findAvailable: true, editDisabledReason: null,
    onFind: () => {}, onRead: () => {}, onEdit: () => {},
  });
}

function channelDecl(): SurfaceHeaderDeclaration {
  const names = ["prism", "nimbus", "bravo", "ray", "triage", "falcon", "warden"];
  return {
    identity: { mark: <Hash aria-hidden="true" />, title: "Nexus" },
    items: [{
      id: "members",
      label: "Members",
      fold: 3,
      content: (
        <span className="nxw-hdr-members" style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
          {names.slice(0, 4).map((name) => <Identicon key={name} seed={name} className="nxw-hdr-avatar" />)}
          <span>+3</span>
        </span>
      ),
    }],
    link: "#Nexus",
  };
}

const SURFACES: Record<string, () => SurfaceHeaderDeclaration> = {
  lane: laneDecl,
  ticket: ticketDecl,
  file: fileDecl,
  channel: channelDecl,
};
const PLACEMENTS: SurfacePlacement[] = ["main", "split", "rail", "overlay", "window"];

function Declare({ make }: { make: () => SurfaceHeaderDeclaration }) {
  const decl = useMemo(make, [make]);
  useSurfaceHeader(decl);
  return <div className="harness-body">body</div>;
}

const runtime = createTestRuntime();

function MainHeaderSeat() {
  const port = useLayoutPort();
  const surface = port.state.surfaces[port.state.activeSurfaceId];
  return (
    <div style={{ height: 36 }}>
      <SurfaceFrameHeaderSeat surface={surface} port={port} />
    </div>
  );
}

function Case({ surface, placement }: { surface: string; placement: SurfacePlacement }) {
  const key = `${surface}-${placement}`;
  const layout = useMemo(() => {
    const state = createDefaultLayout(kind => kind === "surface" ? key : `${key}-${kind}`);
    state.surfaces[key].closePolicy = "close-leaf";
    return state;
  }, [key]);
  const content = (
    <div className="harness-case" data-case={key} style={{ width, height: 120, marginBottom: 12, display: "flex", flexDirection: "column", border: "1px solid var(--lens-border-subtle)" }}>
      {placement === "main" && <MainHeaderSeat />}
      <SurfaceFrame
        seat={placement === "main" ? "header" : "tile"}
        frameKey={key}
        placement={placement}
        title={surface}
        generalAlwaysVisible={placement === "overlay"}
        policy={() => ({ placement, title: surface, detachable: true, hasSiblings: true, link: "x", keepOpen: { kept: false }, handlers })}
        data-surface-id={key}
      >
        <Declare make={SURFACES[surface]!} />
      </SurfaceFrame>
    </div>
  );
  return placement === "main" ? (
    <LensRuntimeProvider runtime={runtime}>
      <WorkbenchEngineProvider>
        <LayoutStoreProvider ephemeral initialLayout={layout}>{content}</LayoutStoreProvider>
      </WorkbenchEngineProvider>
    </LensRuntimeProvider>
  ) : content;
}

function App() {
  return (
    <div style={{ padding: 8, background: "var(--lens-bg-primary)", color: "var(--lens-text-primary)", minHeight: "100vh" }}>
      {Object.keys(SURFACES).flatMap((surface) => PLACEMENTS.map((placement) => <Case key={`${surface}-${placement}`} surface={surface} placement={placement} />))}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
