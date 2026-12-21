import "@/app/layer-order.css";
import "@/app/styles.css";
import "../../../../plugins/lens.nexus/ui/nexus.css";
import "../../../../plugins/lens.nexus/ui/compactionStrip.css";
import { useMemo } from "react";
import { createRoot } from "react-dom/client";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatPanel } from "@/ui/features/chat/ChatPanel";
import { Composer } from "@/ui/features/chat/composer/Composer";
import { registerChatRowRenderer } from "@/ui/features/chat/rendering/chatRenderRegistry";
import { SurfaceFrameRow } from "@/ui/workbench/frame/SurfaceFrameRow";
import { buildNexusChatContract, type NexusConversationRow } from "../../../../plugins/lens.nexus/ui/chatContract";
import { buildLaneHeader } from "../../../../plugins/lens.nexus/ui/laneHeader";
import { CompactingStrip } from "../../../../plugins/lens.nexus/ui/components/CompactingStrip";
import {
  CompactionTranscriptMarker,
  NEXUS_COMPACTION_KIND,
} from "../../../../plugins/lens.nexus/ui/components/CompactionTranscriptMarker";
import { makeRailSection } from "../../../../plugins/lens.nexus/ui/components/RailSection";
import {
  NexusSessionStreamStore,
  type NexusLaneCompactionState,
} from "../../../../plugins/lens.nexus/ui/sessionStreamStore";
import type { NexusSnapshot } from "../../../../plugins/lens.nexus/ui/store";
import type { NexusUi } from "../../../../plugins/lens.nexus/ui/runtime";

registerChatRowRenderer(NEXUS_COMPACTION_KIND, CompactionTranscriptMarker);

const query = new URLSearchParams(window.location.search);
const width = Number(query.get("width")) || 1200;

const T0 = new Date(2026, 10, 27, 14, 32, 0).getTime();

const activeCompaction: NexusLaneCompactionState = {
  active: {
    operationId: "cmp-live-1",
    phase: "started",
    source: "claude-hook",
    trigger: "auto",
    startedAt: T0 - 15_000,
  },
  lastCompleted: null,
};

const rows: NexusConversationRow[] = [
  {
    key: "r-agent-1",
    author: "proctor",
    authorKind: "claude",
    sessionId: "s_proctor",
    mine: false,
    when: T0 - 120_000,
    body: "Read the three forwarder modules and the hook parser. Starting on the delivery path next.",
    projection: "live-aggregate",
  },
  {
    key: "r-compact-done",
    author: "proctor",
    authorKind: "claude",
    sessionId: "s_proctor",
    mine: false,
    when: T0 - 60_000,
    body: "",
    channel: "compaction",
    compaction: {
      operationId: "cmp-prev-0",
      phase: "ended",
      source: "claude-hook",
      trigger: "auto",
      startedAt: T0 - 132_000,
      endedAt: T0 - 60_000,
      durationMs: 72_000,
    },
  },
  {
    key: "r-compact-live",
    author: "proctor",
    authorKind: "claude",
    sessionId: "s_proctor",
    mine: false,
    when: T0 - 15_000,
    body: "",
    channel: "compaction",
    compaction: activeCompaction.active,
  },
];

function Fixture() {
  const researcherDecl = useMemo(
    () =>
      buildLaneHeader({
        member: {
          agentId: "a_proctor",
          name: "proctor",
          sessionId: "s_proctor",
          agent: "claude",
          role: null,
          presence: "busy",
          currentWork: null,
        },
        runtime: {
          agentId: "a_proctor",
          runtimeId: "s_proctor",
          presence: "online",
          harness: "claude",
          transport: "pty",
          cwd: "/workspace",
          model: "claude-opus-4-6",
        },
        turnActive: true,
        workingSince: T0 - 180_000,
        now: T0,
        face: "chat",
        setFace: () => {},
        onInterrupt: () => {},
        avatarSeed: "proctor",
      }),
    [],
  );

  const relayerDecl = useMemo(
    () =>
      buildLaneHeader({
        member: {
          agentId: "a_relayer",
          name: "relayer",
          sessionId: "s_relayer",
          agent: "opencode",
          role: null,
          presence: "busy",
          currentWork: null,
        },
        runtime: {
          agentId: "a_relayer",
          runtimeId: "s_relayer",
          presence: "online",
          harness: "opencode",
          transport: "acp",
          cwd: "/workspace",
          model: "gpt-5",
        },
        turnActive: true,
        workingSince: T0 - 60_000,
        now: T0,
        face: "chat",
        setFace: () => {},
        onInterrupt: () => {},
        avatarSeed: "relayer",
      }),
    [],
  );

  const contract = useMemo(
    () =>
      buildNexusChatContract({
        chatPlane: createChatPlaneContract(),
        mode: "session",
        target: "proctor",
        operatorName: "Operator One",
        rows,
        inFlight: true,
        onSubmit: async () => {},
      }),
    [],
  );

  const Rail = useMemo(() => {
    const stream = new NexusSessionStreamStore();
    stream.bindRuntimeSession("exact:proctor", "s_proctor");
    stream.apply({
      session: "exact:proctor",
      runtimeSessionId: "s_proctor",
      op: "compaction_state",
      state: "active",
      compaction: activeCompaction.active,
    });
    stream.apply({
      session: "exact:proctor",
      runtimeSessionId: "s_proctor",
      op: "queue_snapshot",
      queueRevision: 2,
      queueSequence: 2,
      commands: [
        { commandId: "q1", text: "Check retries", state: "queued", createdAt: 1, sequence: 1, revision: 1 },
        { commandId: "q2", text: "Skip Hermes", state: "queued", createdAt: 2, sequence: 2, revision: 2 },
      ],
    });
    const snapshot: NexusSnapshot = {
      status: { configured: true, connected: true, gatewayUrl: "http://127.0.0.1:4100" },
      threads: [],
      members: [
        { agentId: "a_proctor", name: "proctor", sessionId: "s_proctor", agent: "claude", role: null, presence: "busy", currentWork: null },
        { agentId: "a_relayer", name: "relayer", sessionId: "s_relayer", agent: "opencode", role: null, presence: "online", currentWork: null },
      ],
      runtimes: [],
      avatars: new Map(),
      conversationRevisions: {},
      errors: {},
      loading: false,
    };
    const ui = {
      store: { getSnapshot: () => snapshot, subscribe: () => () => {}, refresh: async () => {} },
      sessionStream: stream,
      sessionLaneKey: (name: string) => `exact:${name}`,
      ctx: { storage: { get: (_k: string, fb: unknown) => fb, set: async () => {} }, fail: () => {} },
      onArchiveChange: () => () => {},
      archivedThreadNames: () => new Set<string>(),
      openConversation: () => {},
      openAgentSession: () => {},
    } as unknown as NexusUi;
    return makeRailSection(ui);
  }, []);

  const railWidth = width >= 900 ? 240 : 210;
  const laneWidth = Math.max(320, width - railWidth - 24);

  return (
    <div
      data-testid="compaction-fixture-root"
      style={{
        display: "flex",
        gap: 12,
        width,
        maxWidth: "100%",
        padding: 6,
        boxSizing: "border-box",
        background: "var(--lens-bg-primary)",
        color: "var(--lens-text-primary)",
        overflow: "hidden",
      }}
    >
      <aside
        data-testid="fixture-rail"
        style={{ width: railWidth, flex: "none", overflow: "hidden", border: "1px solid var(--lens-border-subtle)" }}
      >
        <Rail />
      </aside>
      <div
        data-testid="fixture-lanes"
        style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 12 }}
      >
        <div
          data-testid="fixture-proctor-lane"
          style={{
            width: laneWidth,
            position: "relative",
            maxWidth: "100%",
            height: 560,
            display: "flex",
            flexDirection: "column",
            border: "1px solid var(--lens-border-subtle)",
            overflow: "hidden",
          }}
        >
          <div data-testid="fixture-proctor-header">
            <SurfaceFrameRow
              surfaceId="fixture-proctor"
              title="proctor"
              decl={researcherDecl}
              placement="main"
              actions={[]}
              menuActions={[]}
            />
          </div>
          <div className="nx-main" style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
            <ChatPanel
              header={<CompactingStrip compaction={activeCompaction} waitingCount={2} />}
              contract={contract}
              surfaceId="compacting-strip-fixture"
              className="nx-chat-plane"
              composer={<Composer />}
            />
          </div>
        </div>
        <div
          data-testid="fixture-opencode-header"
          style={{
            width: laneWidth,
            maxWidth: "100%",
            border: "1px solid var(--lens-border-subtle)",
            overflow: "hidden",
          }}
        >
          <SurfaceFrameRow
            surfaceId="fixture-relayer"
            title="relayer"
            decl={relayerDecl}
            placement="main"
            actions={[]}
            menuActions={[]}
          />
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
