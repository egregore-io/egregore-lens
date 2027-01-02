/**
 * Obsidian Deco Agents page (Places + List + Harness pull-over + RAM overview).
 *
 * Strictly presentational: reads all facts UP from shared per-kind stores via
 * `useAgentsPage`, `useAgentActivityFact`, and `getAgentAccountStore`, and
 * invokes separated commands from `agentsPageCommands`.
 */

import { timeOfDay } from "@/ui/design/utils/dayClock";
import { CompactElapsed } from "./components/CompactingStrip";
import { Rings } from "@/ui/design/motion/Rings";
import { StackMotion } from "@/ui/design/motion/StackMotion";
import { Picture, usePictures } from "@/ui/theme-views/Picture";
import { PageComing } from "@/ui/design/patterns/layout";
import { BarFill } from "@/ui/design/motion/Rolls";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhoneAgents } from "./PhoneAgents";
import { PageMotion } from "@/ui/design/motion/PageMotion";
import { useSideSheet } from "@/ui/design/motion/useSideSheet";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  ChevronDown,
  ChevronRight,
  Compass,
  List,
  LogIn,
  Minus,
  Monitor,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Square,
  X,
} from "lucide-react";
import {
  drawWhileSeen,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/ui/design/primitives/overlays";
import { sameHarness, signInHostFromUi } from "./accountSignIn";
import {
  getAgentAccountStore,
  useSessionRunningAccountFact,
} from "./agentAccountStore";
import { useAgentActivityFact } from "./agentActivityStore";
import { resolveAgentLifecycleAvailability } from "./agentLifecycle";
import type { AgentChatTarget, AgentTimelineEventFact } from "./agentSessionFacts";
import {
  useAgentMemberAndRuntime,
  useChatTimelineFact,
  useCurrentStepFact,
} from "./agentSessionSelectors";
import { remoteMachineUnreachableLabel } from "./model";
import { useOpenAgentChat } from "./agentChatBeside";
import { openMachineInSettingsCommand } from "./nexusSettingsCommands";
import {
  openAgentMemoryFromAgentsPage,
  openAgentProfileFromAgentsPage,
  openHarnessFromAgentsPage,
  openNewAgentFromAgentsPage,
  openProviderManagementFromAgentsPage,
  refreshAgentsPage,
  replyAgentPermissionFromAgentsPage,
  restartAgentFromAgentsPage,
  saveAgentRamSettingsCommand,
  stopAgentFromAgentsPage,
} from "./agentsPageCommands";
import {
  LOCAL_MACHINE_LABEL,
  resolveAgentDrawerHeadline,
  type AgentRosterRowFact,
  type ComputerPlaceFact,
  type HarnessSummaryFact,
} from "./agentsPageModel";
import { AgentAccountSwitch } from "./AgentAccountSwitch";
import { AgentsPlace, type AgentsParts } from "./AgentsPlace";
import { formatRunningAccount } from "./chatHeaderCardModel";
import { AccountSignInDialog, type SignInTarget } from "./components/AccountSignIn";
import { useAgentAutoApprove } from "./components/AgentAutoApprove";
import { HarnessMark } from "./components/HarnessMark";
import { GatewayOfflineMark } from "./components/StatusBanner";
import type { LaneHookRequest } from "./hookRequests";
import { Identicon } from "./identicon";
import {
  DEFAULT_AGENT_MEMORY_HIGH,
  DEFAULT_AGENT_MEMORY_MAX,
  parseMemoryLimitBytes,
  type AgentMemorySettingsResponse,
} from "./memorySettingsApi";
import type { NexusUi } from "./runtime";
import { useAgentsPage } from "./useAgentsPage";
import { WindowList, WindowSide } from "@/ui/workbench/wholeScreen";
import { RailLine, RailLines } from "@/plugin/railLines";
import { useAgentsParts, type AgentsPart } from "./agentsParts";
import "./agentsPageDeco.css";

const PLACE_IN_LINE: Readonly<Record<AgentRosterRowFact["stateGroup"], number>> = { waiting: 0, working: 1, quiet: 2, offline: 3 };

const WIDE_HARNESS_POS: Readonly<
  Record<string, readonly [readonly [number, number], readonly [number, number], number]>
> = {
  claude: [[0.105, 0.17], [0.085, 0.085], 66],
  codex: [[0.648, 0.90], [0.915, 0.62], 46],
  agy: [[0.672, 0.095], [0.905, 0.12], 58],
  opencode: [[0.052, 0.475], [0.072, 0.57], 50],
  hermes: [[0.3, 0.91], [0.5, 0.62], 44],
  pi: [[0.12, 0.78], [0.16, 0.88], 44],
};

function harnessOrbitSpec(harness: string, index: number) {
  const known = WIDE_HARNESS_POS[harness];
  if (known) return known;
  const angle = (index + 1) * 1.3;
  return [
    [0.14 + (index % 3) * 0.25, 0.16 + Math.abs(Math.sin(angle)) * 0.7],
    [0.14 + (index % 3) * 0.34, 0.14 + Math.abs(Math.cos(angle)) * 0.6],
    46,
  ] as const;
}

function formatClock(epochMs: number): string {
  const d = new Date(epochMs);
  return timeOfDay(d);
}

let readFor = "";
const readColors = new Map<string, string>();

function readTokenColor(el: HTMLElement | null, token: string): string {
  if (!el || typeof window === "undefined") return "currentColor";
  // Asked once for each look: every question lays the page out anew.
  const { className, dataset, style } = document.documentElement;
  const look = [className, dataset.theme, dataset.lensLook, style.cssText].join("|");
  if (look !== readFor) {
    readFor = look;
    readColors.clear();
  }
  const known = readColors.get(token);
  if (known) return known;
  const probe = document.createElement("span");
  probe.style.color = `var(${token})`;
  probe.style.position = "absolute";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  el.appendChild(probe);
  const resolved = window.getComputedStyle(probe).color || "currentColor";
  probe.remove();
  readColors.set(token, resolved);
  return resolved;
}

function parseGb(raw: string | null | undefined, fallbackGb: number): number {
  const parsed = parseMemoryLimitBytes(raw);
  if (!parsed.ok || parsed.bytes == null || !Number.isFinite(parsed.bytes)) {
    return fallbackGb;
  }
  const gb = parsed.bytes / 1024 ** 3;
  return Math.max(0.5, Math.round(gb * 2) / 2);
}

function formatGb(gb: number): string {
  return `${gb.toFixed(1).replace(/\.0$/, "")} GB`;
}

function toLimitString(gb: number): string {
  return `${gb.toFixed(1).replace(/\.0$/, "")}G`;
}

function AgentSparkline({ ui, row }: { ui: NexusUi; row: AgentRosterRowFact }) {
  const activity = useAgentActivityFact(ui, row.agentId, {
    remote: row.remote,
    enabled: !row.remote && Boolean(row.agentId),
  });
  if (row.remote || activity.status !== "ready" || activity.points.length === 0) {
    return <span className="nx-ag-spark" aria-hidden="true" />;
  }
  const points = activity.points.slice(-42);
  const total = points.reduce((sum, p) => sum + p.count, 0);
  const max = Math.max(1, ...points.map((p) => p.count));
  return (
    <svg
      className="nx-ag-spark"
      viewBox="0 0 126 22"
      preserveAspectRatio="none"
      role="img"
      aria-label={`${total} ${total === 1 ? "message" : "messages"} in the last 42 hours`}
    >
      {points.map((pt, index) => {
        const height = Math.max(1, (pt.count / max) * 22);
        const opacity = (0.2 + (0.7 * index) / Math.max(1, points.length - 1)).toFixed(2);
        return (
          <rect
            key={pt.start}
            x={index * 3}
            y={22 - height}
            width="1.9"
            height={height}
            rx="0.6"
            fill="currentColor"
            opacity={opacity}
          />
        );
      })}
    </svg>
  );
}

type PlaceNodeLayout = Readonly<{
  place: ComputerPlaceFact;
  x: number;
  y: number;
  r: number;
  calm: boolean;
}>;

function computePlaceLayouts(
  computers: readonly ComputerPlaceFact[],
  width: number,
  height: number,
  narrow: boolean,
): readonly PlaceNodeLayout[] {
  const visible = computers.slice(0, 3);
  const size = Math.min(width * 0.5, height * 1.02);
  const remoteWide: ReadonlyArray<readonly [number, number, number]> = [
    [0.83, 0.25, 0.42],
    [0.82, 0.74, 0.5],
  ];
  const remoteNarrow: ReadonlyArray<readonly [number, number, number]> = [
    [0.24, 0.8, 0.42],
    [0.76, 0.8, 0.46],
  ];

  let remoteIdx = 0;
  return visible.map((place) => {
    if (place.isLocal) {
      const fx = narrow ? 0.5 : 0.44;
      const fy = narrow ? 0.36 : 0.5;
      return {
        place,
        x: fx * width,
        y: fy * height,
        r: Math.max(72, size * (narrow ? 0.58 : 0.46)),
        calm: place.totalCount > 18,
      };
    }
    const slot = (narrow ? remoteNarrow : remoteWide)[remoteIdx] ?? [0.82, 0.74, 0.44];
    remoteIdx += 1;
    return {
      place,
      x: slot[0] * width,
      y: (narrow ? 0.82 : slot[1]) * height,
      r: Math.max(46, size * slot[2] * (narrow ? 0.66 : 0.46)),
      calm: place.totalCount > 18,
    };
  });
}

function PlacesCanvasView({
  pageRef,
  computers,
  usedHarnesses,
  allRows,
  expandedProject,
  onSelectAgent,
  onSelectHarness,
  onExpandProject,
  onShowAllForMachine,
}: {
  pageRef: React.RefObject<HTMLDivElement | null>;
  computers: readonly ComputerPlaceFact[];
  usedHarnesses: readonly HarnessSummaryFact[];
  allRows: readonly AgentRosterRowFact[];
  expandedProject: string | null;
  onSelectAgent: (agentKey: string) => void;
  onSelectHarness: (harness: string) => void;
  onExpandProject: (projectId: string | null) => void;
  onShowAllForMachine: (machine: string) => void;
}) {
  const mapRef = useRef<HTMLDivElement>(null);
  const bgCanvasRef = useRef<HTMLCanvasElement>(null);
  const ovCanvasRef = useRef<HTMLCanvasElement>(null);
  const progRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  /** How long each program has drifted, so that pointing at one does not set them all back. */
  const driftRef = useRef<Record<string, number>>({});
  const facePosRef = useRef<
    Array<{ key: string; harness: string; working: boolean; x: number; y: number }>
  >([]);
  const overflowDotsRef = useRef<
    Array<{ agent: AgentRosterRowFact; x: number; y: number; r: number }>
  >([]);
  const [box, setBox] = useState({ width: 1120, height: 700 });
  const [hotHarness, setHotHarness] = useState<string | null>(null);
  const [hoveredDot, setHoveredDot] = useState<{
    agent: AgentRosterRowFact;
    x: number;
    y: number;
  } | null>(null);

  useLayoutEffect(() => {
    const el = mapRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth || 1120;
      const h = el.clientHeight || 700;
      setBox((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const narrow = box.width < 900;
  const layouts = useMemo(
    () => computePlaceLayouts(computers, box.width, box.height, narrow),
    [computers, box.width, box.height, narrow],
  );

  const localPlace = layouts.find((l) => l.place.isLocal) ?? layouts[0] ?? null;
  const isCalm = Boolean(localPlace?.calm);
  const pictures = usePictures();

  // Resolve active faces and overflow dots per place (respecting expanded project cluster on local machine)
  const renderedPlaces = useMemo(() => {
    return layouts.map((layout) => {
      const isExpandedLocal = Boolean(expandedProject && layout.place.isLocal);
      const activeCluster = isExpandedLocal
        ? layout.place.clusters.find((c) => c.id === expandedProject) ?? null
        : null;
      const clusterRows = activeCluster
        ? allRows.filter((r) => activeCluster.agentKeys.includes(r.key))
        : null;
      const expandedCap = narrow ? 12 : 14;
      const expandedLimit =
        clusterRows && clusterRows.length <= (narrow ? 14 : 18)
          ? clusterRows.length
          : expandedCap;
      const faces = clusterRows
        ? clusterRows.slice(0, expandedLimit)
        : layout.place.shownFaces;
      const overflowAgents = clusterRows ? clusterRows.slice(expandedLimit) : [];
      return {
        ...layout,
        activeCluster,
        faces,
        overflowAgents,
      };
    });
  }, [layouts, expandedProject, allRows, narrow]);

  // Keep face and expanded-cluster overflow dot coordinates synced for overlay canvas
  facePosRef.current = [];
  overflowDotsRef.current = [];
  for (const item of renderedPlaces) {
    const count = Math.max(1, item.faces.length);
    item.faces.forEach((face, idx) => {
      const angle = -Math.PI / 2 + ((idx + 0.5) / count) * Math.PI * 2;
      facePosRef.current.push({
        key: face.key,
        harness: face.harness,
        working: face.stateGroup === "working",
        x: item.x + Math.cos(angle) * item.r,
        y: item.y + Math.sin(angle) * item.r,
      });
    });
    if (item.overflowAgents.length > 0) {
      let gap = 13;
      let rings: number[] = [];
      for (;;) {
        rings = [];
        for (let rr = item.r * 0.8; rr > item.r * 0.46; rr -= gap * 1.25) {
          rings.push(rr);
        }
        const cap = rings.reduce((sum, rr) => sum + Math.floor((Math.PI * 2 * rr) / gap), 0);
        if (cap >= item.overflowAgents.length || gap < 3) break;
        gap *= 0.93;
      }
      let cursor = 0;
      rings.forEach((rr, ringIdx) => {
        const cap = Math.max(1, Math.floor((Math.PI * 2 * rr) / gap));
        const n = Math.min(cap, item.overflowAgents.length - cursor);
        for (let i = 0; i < n; i += 1) {
          const agent = item.overflowAgents[cursor++];
          if (!agent) break;
          const a = -Math.PI / 2 + (i / n) * Math.PI * 2 + ringIdx * 0.06;
          overflowDotsRef.current.push({
            agent,
            x: item.x + Math.cos(a) * rr,
            y: item.y + Math.sin(a) * rr,
            r: Math.min(2.6, gap * 0.25),
          });
        }
      });
    }
  }

  // Draw concentric hexagonal rosettes + remote connectors (theme-aware via --lens-agents-ring)
  useEffect(() => {
    const canvas = bgCanvasRef.current;
    if (!canvas || box.width <= 0 || box.height <= 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(box.width * dpr);
    canvas.height = Math.round(box.height * dpr);

    const ringColor = readTokenColor(pageRef.current, "--lens-agents-ring");

    const drawHex = (cx: number, cy: number, radius: number, rot: number) => {
      ctx.beginPath();
      for (let i = 0; i <= 6; i += 1) {
        const a = (i / 6) * Math.PI * 2 + Math.PI / 6 + rot;
        const px = cx + Math.cos(a) * radius;
        const py = cy + Math.sin(a) * radius;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
    };

    const paint = (ts: number) => {
      const t = reducedMotion ? 0 : ts / 1000;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, box.width, box.height);
      ctx.strokeStyle = ringColor;

      const primary = layouts[0];
      if (primary) {
        ctx.globalAlpha = 0.12;
        ctx.lineWidth = 0.9;
        for (const peer of layouts.slice(1)) {
          for (let l = 0; l < 7; l += 1) {
            const v = (l - 3) * 3;
            ctx.beginPath();
            ctx.moveTo(primary.x, primary.y + v);
            ctx.bezierCurveTo(
              (primary.x + peer.x) / 2,
              primary.y + v * 3 + Math.sin(t * 0.3 + l) * 4,
              (primary.x + peer.x) / 2,
              peer.y - v * 3,
              peer.x,
              peer.y + v,
            );
            ctx.stroke();
          }
        }
      }

      for (const p of layouts) {
        const isPrimary = p === primary;
        const rings = isPrimary ? 30 : 12;
        ctx.save();
        ctx.globalAlpha = 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r * 1.02, 0, Math.PI * 2);
        ctx.globalCompositeOperation = "destination-out";
        ctx.fill();
        ctx.restore();

        ctx.strokeStyle = ringColor;
        ctx.lineWidth = 0.8;
        for (let l = 0; l < rings; l += 1) {
          const v = l / Math.max(1, rings - 1);
          drawHex(
            p.x,
            p.y,
            p.r * (1 - v * 0.62),
            v * 0.55 + t * 0.02 * (isPrimary ? 1 : -1),
          );
          const alpha = isPrimary
            ? 0.06 + 0.3 * Math.pow(v, 1.4)
            : 0.05 + 0.16 * v;
          ctx.globalAlpha = alpha;
          ctx.stroke();
        }

        const grad = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.r * 0.42);
        grad.addColorStop(0, ringColor);
        grad.addColorStop(1, "transparent");
        ctx.save();
        ctx.globalAlpha = 0.95;
        ctx.globalCompositeOperation = "destination-out";
        ctx.fillStyle = grad;
        ctx.fillRect(p.x - p.r, p.y - p.r, p.r * 2, p.r * 2);
        ctx.restore();
      }
      ctx.globalAlpha = 1;
    };

    paint(performance.now());
    return reducedMotion ? undefined : drawWhileSeen(canvas, paint);
  }, [layouts, box.width, box.height, pageRef, pictures]);

  // Animate floating program medallions + hover/focus highlight wires
  useEffect(() => {
    const canvas = ovCanvasRef.current;
    if (!canvas || box.width <= 0 || box.height <= 0) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(box.width * dpr);
    canvas.height = Math.round(box.height * dpr);

    const drift = driftRef.current;
    let lastTs = 0;
    const ringColor = readTokenColor(pageRef.current, "--lens-agents-ring");
    const titleColor = readTokenColor(pageRef.current, "--lens-agents-title");
    const liveColor = readTokenColor(pageRef.current, "--lens-live");
    const warnColor = readTokenColor(pageRef.current, "--lens-warning");

    const paint = (ts: number) => {
      const t = reducedMotion ? 0 : ts / 1000;
      const dt = lastTs === 0 ? 0 : Math.max(0, Math.min(0.1, (ts - lastTs) / 1000));
      lastTs = ts;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, box.width, box.height);

      // Paint individual overflow agent dots when an expanded project cluster exceeds the face ring
      overflowDotsRef.current.forEach((dot, idx) => {
        const state = dot.agent.stateGroup;
        const on = !hotHarness || dot.agent.harness === hotHarness;
        const isOver = hoveredDot?.agent.key === dot.agent.key;
        const radius = isOver
          ? dot.r + 3
          : dot.r *
            (state === "working"
              ? 1.12 + 0.16 * Math.sin(t * 1.6 + idx)
              : state === "waiting"
                ? 1.3
                : 1);
        ctx.beginPath();
        ctx.arc(dot.x, dot.y, radius, 0, Math.PI * 2);
        if (isOver) {
          ctx.fillStyle = titleColor;
          ctx.globalAlpha = 1;
        } else if (state === "waiting") {
          ctx.fillStyle = warnColor;
          ctx.globalAlpha = on ? 1 : 0.15;
        } else if (state === "working") {
          ctx.fillStyle = liveColor;
          ctx.globalAlpha = on ? 0.95 : 0.13;
        } else {
          ctx.fillStyle = ringColor;
          ctx.globalAlpha = hotHarness ? (on ? 0.95 : 0.1) : 0.4;
        }
        ctx.fill();
      });
      ctx.globalAlpha = 1;

      const origin = layouts[0] ?? { x: box.width * 0.44, y: box.height * 0.5 };

      usedHarnesses.forEach((h, i) => {
        const el = progRefs.current[h.harness];
        if (!el) return;
        const spec = harnessOrbitSpec(h.harness, i);
        const anchor = narrow ? spec[1] : spec[0];
        const diameter = narrow ? spec[2] * 0.8 : spec[2];
        if (hotHarness !== h.harness) drift[h.harness] = (drift[h.harness] ?? 0) + dt;
        const k = drift[h.harness] ?? 0;
        const x = Math.max(
          46,
          Math.min(
            box.width - 46,
            anchor[0] * box.width +
              Math.sin(k * (0.21 + i * 0.035) + i * 1.9) * 13 +
              Math.sin(k * 0.09 + i) * 7,
          ),
        );
        const y = Math.max(
          diameter / 2 + 12,
          Math.min(
            box.height - diameter / 2 - 32,
            anchor[1] * box.height + Math.cos(k * (0.17 + i * 0.04) + i * 2.7) * 11,
          ),
        );
        el.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;

        if (hotHarness !== h.harness) return;
        const targets = facePosRef.current.filter((f) => f.harness === h.harness);
        targets.forEach((target, j) => {
          const cx = (x + target.x) / 2 + (origin.x - (x + target.x) / 2) * 0.1;
          const cy = (y + target.y) / 2 + (origin.y - (y + target.y) / 2) * 0.1;
          ctx.strokeStyle = ringColor;
          ctx.globalAlpha = target.working ? 0.5 : 0.24;
          ctx.lineWidth = 0.9;
          for (let l = -1; l < 2; l += 1) {
            ctx.beginPath();
            ctx.moveTo(x, y);
            ctx.quadraticCurveTo(cx + l * 5, cy + l * 5, target.x, target.y);
            ctx.stroke();
          }
          if (target.working) {
            const u = (t * 0.35 + j * 0.27) % 1;
            const v = 1 - u;
            ctx.globalAlpha = 1;
            ctx.fillStyle = titleColor;
            ctx.beginPath();
            ctx.arc(
              v * v * x + 2 * v * u * cx + u * u * target.x,
              v * v * y + 2 * v * u * cy + u * u * target.y,
              2.6,
              0,
              Math.PI * 2,
            );
            ctx.fill();
          }
        });
      });
      ctx.globalAlpha = 1;
    };

    paint(performance.now());
    return reducedMotion ? undefined : drawWhileSeen(canvas, paint);
  }, [usedHarnesses, hotHarness, hoveredDot, layouts, box.width, box.height, narrow, pageRef]);

  const findDotAt = useCallback((clientX: number, clientY: number) => {
    const map = mapRef.current;
    if (!map || overflowDotsRef.current.length === 0) return null;
    const rect = map.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    let best: (typeof overflowDotsRef.current)[number] | null = null;
    let bestDistSq = 81;
    for (const dot of overflowDotsRef.current) {
      const distSq = (dot.x - x) ** 2 + (dot.y - y) ** 2;
      if (distSq < bestDistSq) {
        bestDistSq = distSq;
        best = dot;
      }
    }
    return best;
  }, []);

  return (
    <div
      ref={mapRef}
      className="nx-ag-map"
      data-testid="nexus-agents-places"
      data-calm={isCalm ? "true" : undefined}
      data-picking={hotHarness ? "true" : undefined}
      style={hoveredDot ? { cursor: "pointer" } : undefined}
      onPointerMove={(event) => {
        if ((event.target as Element | null)?.closest("button")) {
          if (hoveredDot) setHoveredDot(null);
          return;
        }
        const hit = findDotAt(event.clientX, event.clientY);
        if (!hit) {
          if (hoveredDot) setHoveredDot(null);
        } else if (hoveredDot?.agent.key !== hit.agent.key) {
          setHoveredDot({ agent: hit.agent, x: hit.x, y: hit.y });
        }
      }}
      onPointerLeave={() => {
        if (hoveredDot) setHoveredDot(null);
      }}
      onClick={(event) => {
        if ((event.target as Element | null)?.closest("button")) return;
        const hit = findDotAt(event.clientX, event.clientY);
        if (hit) onSelectAgent(hit.agent.key);
      }}
    >
      {pictures ? <>
        <Picture kind="backdrop" name="agents" className="nx-ag-ground" />
        {layouts.map(({ place, x, y, r }) => <Picture key={place.machine} kind="computer" name={place.machine} className="nx-ag-body" style={{ left: x, top: y, inlineSize: r * 1.16 }} />)}
      </> : <canvas ref={bgCanvasRef} className="nx-ag-canvas" aria-hidden="true" />}
      <canvas ref={ovCanvasRef} className="nx-ag-canvas is-overlay" aria-hidden="true" />

      <div className="nx-ag-spots">
        {renderedPlaces.map((item) => {
          const { place, x, y, r, faces, activeCluster } = item;
          const count = Math.max(1, faces.length);
          const clusters =
            place.isLocal && !activeCluster && place.clusters.length > 0
              ? place.clusters
              : [];
          const maxClusterCount = Math.max(1, ...clusters.map((c) => c.count));
          const maxDotRadius = Math.max(5, r * 0.05);
          const radii = clusters.map((c) =>
            Math.max(4, maxDotRadius * Math.sqrt(c.count / maxClusterCount)),
          );
          // Alternate largest clusters symmetrically around the inner ring (matching approved drawing)
          const orderedIndices: number[] = [];
          clusters.forEach((_, idx) => {
            if (idx % 2 === 1) orderedIndices.push(idx);
            else orderedIndices.unshift(idx);
          });
          const totalArc = radii.reduce((s, rad) => s + rad + 16, 0);
          let clusterAngle = -Math.PI / 2;

          return (
            <div key={place.machine}>
              {orderedIndices.map((idx) => {
                const cluster = clusters[idx]!;
                const rad = radii[idx] ?? 5;
                const half = ((rad + 16) / Math.max(1, totalArc)) * Math.PI;
                let angle: number;
                if (clusters.length === 1) {
                  // Keep a lone project dot clear of "This computer" and "Show all" at 6 o'clock
                  angle = -Math.PI / 6;
                } else {
                  clusterAngle += half;
                  angle = clusterAngle;
                  clusterAngle += half;
                }
                const cx = x + Math.cos(angle) * (r * 0.68);
                const cy = y + Math.sin(angle) * (r * 0.68);
                const tipShift = Math.max(0, 138 - cx) - Math.max(0, cx + 138 - box.width);
                const matched = hotHarness ? cluster.harnessCounts[hotHarness] ?? 0 : cluster.count;
                const detail = [
                  `${cluster.count} ${cluster.count === 1 ? "agent" : "agents"}`,
                  cluster.workingCount ? `${cluster.workingCount} working` : null,
                  cluster.waitingCount
                    ? `${cluster.waitingCount} ${cluster.waitingCount === 1 ? "waits" : "wait"} for you`
                    : null,
                ]
                  .filter(Boolean)
                  .join(", ");
                return (
                  <button
                    key={cluster.id}
                    type="button"
                    className="nx-ag-cluster"
                    style={
                      {
                        left: `${cx}px`,
                        top: `${cy}px`,
                        width: `${rad * 2}px`,
                        height: `${rad * 2}px`,
                        "--nx-ag-tip-shift": `${Math.round(tipShift)}px`,
                      } as CSSProperties
                    }
                    data-dim={hotHarness && matched === 0 ? "true" : undefined}
                    data-on={hotHarness && matched > 0 ? "true" : undefined}
                    aria-label={`${cluster.label}, ${detail}, press to open`}
                    onClick={() => onExpandProject(cluster.id)}
                  >
                    <em>
                      <b>{cluster.label}</b>
                      {detail}
                    </em>
                  </button>
                );
              })}

              <div
                className={`nx-ag-place${place.hasShowAll && !activeCluster ? " is-quiet" : ""}`}
                style={{ left: `${x}px`, top: `${y}px` }}
              >
                <b title={activeCluster ? activeCluster.label : place.machine}>
                  {activeCluster ? activeCluster.label : place.machine}
                </b>
                <span>
                  {activeCluster
                    ? `${activeCluster.count} ${activeCluster.count === 1 ? "agent" : "agents"}`
                    : `${place.totalCount} ${place.totalCount === 1 ? "agent" : "agents"}`}
                </span>
                {activeCluster ? (
                  <button
                    type="button"
                    className="nx-ag-all-btn"
                    onClick={() => onExpandProject(null)}
                  >
                    Back
                  </button>
                ) : place.hasShowAll ? (
                  <button
                    type="button"
                    className="nx-ag-all-btn"
                    onClick={() => onShowAllForMachine(place.machine)}
                  >
                    Show all
                  </button>
                ) : null}
              </div>

              {faces.map((agent, idx) => {
                const angle = -Math.PI / 2 + ((idx + 0.5) / count) * Math.PI * 2;
                const fx = Math.max(
                  36,
                  Math.min(box.width - 36, x + Math.cos(angle) * r),
                );
                const fy = Math.max(
                  36,
                  Math.min(box.height - 46, y + Math.sin(angle) * r),
                );
                return (
                  <button
                    key={agent.key}
                    type="button"
                    className="nx-ag-node"
                    data-state={agent.stateGroup}
                    data-match={hotHarness === agent.harness ? "true" : undefined}
                    style={{ left: `${fx}px`, top: `${fy}px` }}
                    title={`${agent.name}: ${agent.statusLabel}`}
                    aria-label={`${agent.name}, ${agent.statusLabel}`}
                    onClick={() => onSelectAgent(agent.key)}
                  >
                    <span className="nx-ag-node-face">
                      <Identicon name={agent.avatarSeed} />
                    </span>
                    <i className="nx-ag-dot" data-state={agent.stateGroup} aria-hidden="true"><Rings when={agent.stateGroup} of={agent.key} /></i>
                    <em>{agent.name}</em>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>

      <div className="nx-ag-progs">
        {usedHarnesses.map((item, idx) => {
          const spec = harnessOrbitSpec(item.harness, idx);
          const diameter = narrow ? spec[2] * 0.8 : spec[2];
          return (
            <button
              key={item.harness}
              ref={(el) => {
                progRefs.current[item.harness] = el;
              }}
              type="button"
              className="nx-ag-pg"
              style={{ width: `${diameter}px`, height: `${diameter}px` }}
              data-match={hotHarness === item.harness ? "true" : undefined}
              aria-label={`${item.name}, ${item.agentCount} ${item.agentCount === 1 ? "agent" : "agents"}`}
              onPointerEnter={() => setHotHarness(item.harness)}
              onPointerLeave={() => setHotHarness((cur) => (cur === item.harness ? null : cur))}
              onFocus={() => setHotHarness(item.harness)}
              onBlur={() => setHotHarness((cur) => (cur === item.harness ? null : cur))}
              onClick={() => onSelectHarness(item.harness)}
            >
              <span className="nx-ag-pg-mark">
                <HarnessMark harness={item.harness} size={Math.round(diameter * 0.46)} decorative />
              </span>
              <em>{item.name}</em>
            </button>
          );
        })}
      </div>

      {hoveredDot ? (
        <div
          className="nx-ag-dot-tip"
          style={{
            left: `${Math.min(box.width - 140, Math.max(140, hoveredDot.x))}px`,
            top: `${hoveredDot.y}px`,
          }}
        >
          <span className="nx-ag-dot-tip-face">
            <Identicon name={hoveredDot.agent.avatarSeed} />
          </span>
          <span>
            <b>{hoveredDot.agent.displayName}</b>
            {hoveredDot.agent.currentWork || hoveredDot.agent.statusLabel}
          </span>
        </div>
      ) : null}

      <p className="nx-ag-hint">
        <span>
          <i className="nx-ag-dot" data-state="working" aria-hidden="true" />
          Working
        </span>
        <span>
          <i className="nx-ag-dot" data-state="waiting" aria-hidden="true" />
          Waits for you
        </span>
        {!isCalm || expandedProject ? (
          <span>
            <i className="nx-ag-dot" data-state="quiet" aria-hidden="true" />
            Quiet
          </span>
        ) : null}
        {isCalm ? (
          <span>
            <i className="nx-ag-cluster-swatch" aria-hidden="true" />
            A project, bigger with more agents
          </span>
        ) : null}
      </p>
    </div>
  );
}

function HarnessPullOverSheet({
  ui,
  harnessItem,
  harnessRows,
  ramSettings,
  ramObservedAt,
  pageOpenedAt,
  offline,
  onClose,
  onShowInList,
  onOpenRamOverview,
  onSelectAgent,
}: {
  ui: NexusUi;
  harnessItem: HarnessSummaryFact;
  harnessRows: readonly AgentRosterRowFact[];
  ramSettings: AgentMemorySettingsResponse | null;
  ramObservedAt: number | null;
  pageOpenedAt: number;
  offline: boolean;
  onClose: () => void;
  onShowInList: () => void;
  onOpenRamOverview: () => void;
  onSelectAgent: (agentKey: string) => void;
}) {
  const sheet = useSideSheet();
  const accountStore = useMemo(() => getAgentAccountStore(ui), [ui]);
  const accountsSnapshot = useSyncExternalStore(
    accountStore.subscribe,
    accountStore.getSnapshot,
    accountStore.getSnapshot,
  );
  useEffect(() => {
    accountStore.ensureLoaded();
  }, [accountStore]);

  const harnessAccounts = useMemo(
    () =>
      accountsSnapshot.status === "ready"
        ? accountsSnapshot.accounts.filter(
            (a) => sameHarness(a.harness, harnessItem.harness) && a.status !== "archived",
          )
        : [],
    [accountsSnapshot, harnessItem.harness],
  );

  const [saving, setSaving] = useState(false);

  const globalHighGb = parseGb(
    ramSettings?.global.memoryHigh ?? ramSettings?.defaults.memoryHigh ?? DEFAULT_AGENT_MEMORY_HIGH,
    6,
  );
  const globalMaxGb = parseGb(
    ramSettings?.global.memoryMax ?? ramSettings?.defaults.memoryMax ?? DEFAULT_AGENT_MEMORY_MAX,
    8,
  );
  const ownOverride = ramSettings?.harnesses[harnessItem.harness];
  const hasOwnLimits = Boolean(
    ownOverride?.memoryHigh?.trim() || ownOverride?.memoryMax?.trim(),
  );
  const ownHighGb = parseGb(ownOverride?.memoryHigh, globalHighGb);
  const ownMaxGb = parseGb(ownOverride?.memoryMax, globalMaxGb);

  const persistLimits = async (nextOwn: { high: number; max: number } | null) => {
    if (!ramSettings || offline) return;
    setSaving(true);
    try {
      const nextHarnesses = { ...ramSettings.harnesses };
      if (nextOwn) {
        nextHarnesses[harnessItem.harness] = {
          ...(nextHarnesses[harnessItem.harness] ?? {}),
          memoryHigh: toLimitString(nextOwn.high),
          memoryMax: toLimitString(nextOwn.max),
        };
      } else {
        const current = nextHarnesses[harnessItem.harness];
        if (current?.env && Object.keys(current.env).length > 0) {
          nextHarnesses[harnessItem.harness] = {
            memoryHigh: null,
            memoryMax: null,
            env: current.env,
          };
        } else {
          delete nextHarnesses[harnessItem.harness];
        }
      }
      await saveAgentRamSettingsCommand(ui, {
        global: ramSettings.global,
        harnesses: nextHarnesses,
        agents: ramSettings.agents,
      });
    } catch (error) {
      ui.ctx?.fail?.("nexus.save_ram_settings", error);
    } finally {
      setSaving(false);
    }
  };

  const stepOwn = (which: "high" | "max", delta: number) => {
    let high = ownHighGb;
    let max = ownMaxGb;
    if (which === "high") {
      high = Math.max(0.5, Math.min(64, high + delta));
      if (high > max) max = high;
    } else {
      max = Math.max(0.5, Math.min(64, max + delta));
      if (max < high) high = max;
    }
    void persistLimits({ high, max });
  };

  const staleStamp =
    ramObservedAt !== null && ramObservedAt < pageOpenedAt
      ? ` · from ${formatClock(ramObservedAt)}`
      : "";

  return (
    <section
      ref={sheet}
      className="nx-ag-sheet"
      aria-label={harnessItem.name}
      data-testid="nexus-agents-harness-sheet"
    >
      <button
        type="button"
        className="nx-ag-btn is-quiet nx-ag-sheet-close"
        aria-label="Close"
        onClick={onClose}
      >
        <X aria-hidden="true" />
      </button>

      <div className="nx-ag-sheet-head">
        <span className="nx-ag-bigm">
          <HarnessMark harness={harnessItem.harness} size={34} decorative />
        </span>
        <div>
          <button
            type="button"
            className="nx-ag-sheet-title-btn"
            title={`Open the page of ${harnessItem.name}`}
            onClick={() => openHarnessFromAgentsPage(ui, harnessItem.harness)}
          >
            <span>{harnessItem.name}</span>
            <ChevronRight aria-hidden="true" />
          </button>
          <p className="nx-ag-rw-role">On this computer</p>
        </div>
      </div>

      <p className="nx-ag-sheet-lead">
        {harnessItem.agentCount}{" "}
        {harnessItem.agentCount === 1 ? "agent runs" : "agents run"} on it,{" "}
        {harnessItem.workingCount || "none"} working now.
      </p>

      <div className="nx-ag-sheet-go">
        <button
          type="button"
          className="nx-ag-btn is-key"
          disabled={offline}
          onClick={() => openNewAgentFromAgentsPage(ui, harnessItem.harness)}
        >
          <Plus aria-hidden="true" />
          New agent on {harnessItem.name}
        </button>
        <button
          type="button"
          className="nx-ag-btn"
          onClick={() => openHarnessFromAgentsPage(ui, harnessItem.harness)}
        >
          <Settings aria-hidden="true" />
          Set up {harnessItem.name}
        </button>
        <button type="button" className="nx-ag-btn" onClick={onShowInList}>
          Show in the list
        </button>
      </div>

      <h3 className="nx-ag-sec">RAM</h3>
      <p className="nx-ag-big-stat">
        {harnessItem.totalRamLabel ? (
          <>
            <b>{harnessItem.totalRamLabel}</b> for {harnessItem.agentCount}{" "}
            {harnessItem.agentCount === 1 ? "agent" : "agents"}
            {harnessItem.largestAgentRamLabel
              ? `, the biggest uses ${harnessItem.largestAgentRamLabel}`
              : ""}
            {staleStamp}
          </>
        ) : (
          "No RAM reading yet."
        )}
      </p>

      {ramSettings ? (
        <>
          <label className="nx-ag-line-row">
            <span className="nx-ag-line-copy">
              <b>Own limits for {harnessItem.name}</b>
              <small>
                {hasOwnLimits
                  ? "Each of its agents follows these"
                  : `Its agents follow the limits for everyone, ${formatGb(globalHighGb)} and ${formatGb(globalMaxGb)}`}
              </small>
            </span>
            <span className="nx-ag-switch">
              <input
                type="checkbox"
                role="switch"
                aria-label={`Own limits for ${harnessItem.name}`}
                checked={hasOwnLimits}
                disabled={saving || offline}
                onChange={(e) =>
                  void persistLimits(
                    e.currentTarget.checked
                      ? { high: globalHighGb, max: globalMaxGb }
                      : null,
                  )
                }
              />
              <span className="nx-ag-switch-track" aria-hidden="true" />
            </span>
          </label>

          {hasOwnLimits ? (
            <>
              <div className="nx-ag-line-row">
                <span className="nx-ag-line-copy">
                  <b>Slow down at</b>
                  <small>The agent keeps working, only slower</small>
                </span>
                <span className="nx-ag-stepper">
                  <button
                    type="button"
                    className="nx-ag-btn is-quiet is-step"
                    aria-label="Less slow down limit"
                    disabled={saving || offline}
                    onClick={() => stepOwn("high", -0.5)}
                  >
                    <Minus aria-hidden="true" />
                  </button>
                  <b>{formatGb(ownHighGb)}</b>
                  <button
                    type="button"
                    className="nx-ag-btn is-quiet is-step"
                    aria-label="More slow down limit"
                    disabled={saving || offline}
                    onClick={() => stepOwn("high", 0.5)}
                  >
                    <Plus aria-hidden="true" />
                  </button>
                </span>
              </div>
              <div className="nx-ag-line-row">
                <span className="nx-ag-line-copy">
                  <b>Stop at</b>
                  <small>The agent stops and starts again</small>
                </span>
                <span className="nx-ag-stepper">
                  <button
                    type="button"
                    className="nx-ag-btn is-quiet is-step"
                    aria-label="Less stop limit"
                    disabled={saving || offline}
                    onClick={() => stepOwn("max", -0.5)}
                  >
                    <Minus aria-hidden="true" />
                  </button>
                  <b>{formatGb(ownMaxGb)}</b>
                  <button
                    type="button"
                    className="nx-ag-btn is-quiet is-step"
                    aria-label="More stop limit"
                    disabled={saving || offline}
                    onClick={() => stepOwn("max", 0.5)}
                  >
                    <Plus aria-hidden="true" />
                  </button>
                </span>
              </div>
            </>
          ) : null}
        </>
      ) : null}

      <p className="nx-ag-sheet-note">
        Counts from the next start of each agent. An agent with limits of its own keeps them.{" "}
        <button type="button" className="nx-ag-link-btn" onClick={onOpenRamOverview}>
          All agents and programs
        </button>
      </p>

      <div className="nx-ag-facts-grid">
        <div>
          <small>Account</small>
          <button
            type="button"
            onClick={() => openProviderManagementFromAgentsPage(ui)}
          >
            {harnessAccounts.length > 0
              ? harnessAccounts.map((a) => a.label).join(", ")
              : accountsSnapshot.status === "loading"
                ? "Checking…"
                : "None yet"}
          </button>
        </div>
        <div>
          <small>Working now</small>
          <span>{harnessItem.workingCount}</span>
        </div>
      </div>

      {harnessRows.length > 0 ? (
        <>
          <h3 className="nx-ag-sec">Its agents</h3>
          {harnessRows.slice(0, 12).map((agent) => (
            <button
              key={agent.key}
              type="button"
              className="nx-ag-sheet-agent"
              onClick={() => onSelectAgent(agent.key)}
            >
              <span className="nx-ag-sheet-agent-face">
                <Identicon name={agent.avatarSeed} />
              </span>
              <span className="nx-ag-rw-c1">
                <span className="nx-ag-rw-name">{agent.name}</span>
                <span className="nx-ag-rw-role">
                  {agent.currentWork || agent.roleLabel || agent.machine}
                </span>
              </span>
              <i className="nx-ag-dot" data-state={agent.stateGroup} aria-hidden="true"><Rings when={agent.stateGroup} of={agent.key} /></i>
            </button>
          ))}
        </>
      ) : null}
    </section>
  );
}

function RamOverviewSheet({
  ui,
  ramOverview,
  ramSettings,
  ramObservedAt,
  pageOpenedAt,
  offline,
  onClose,
  onOpenHarness,
}: {
  ui: NexusUi;
  ramOverview: ReturnType<typeof useAgentsPage>["summary"]["ramOverview"];
  ramSettings: AgentMemorySettingsResponse | null;
  ramObservedAt: number | null;
  pageOpenedAt: number;
  offline: boolean;
  onClose: () => void;
  onOpenHarness: (harness: string) => void;
}) {
  const sheet = useSideSheet();
  const [showAllAgents, setShowAllAgents] = useState(false);
  const [saving, setSaving] = useState(false);

  const globalHighGb = parseGb(
    ramSettings?.global.memoryHigh ?? ramSettings?.defaults.memoryHigh ?? DEFAULT_AGENT_MEMORY_HIGH,
    6,
  );
  const globalMaxGb = parseGb(
    ramSettings?.global.memoryMax ?? ramSettings?.defaults.memoryMax ?? DEFAULT_AGENT_MEMORY_MAX,
    8,
  );

  const stepGlobal = async (which: "high" | "max", delta: number) => {
    if (!ramSettings || offline) return;
    let high = globalHighGb;
    let max = globalMaxGb;
    if (which === "high") {
      high = Math.max(0.5, Math.min(64, high + delta));
      if (high > max) max = high;
    } else {
      max = Math.max(0.5, Math.min(64, max + delta));
      if (max < high) high = max;
    }
    setSaving(true);
    try {
      await saveAgentRamSettingsCommand(ui, {
        global: {
          memoryHigh: toLimitString(high),
          memoryMax: toLimitString(max),
        },
        harnesses: ramSettings.harnesses,
        agents: ramSettings.agents,
      });
    } catch (error) {
      ui.ctx?.fail?.("nexus.save_ram_settings", error);
    } finally {
      setSaving(false);
    }
  };

  const totalBytes = Math.max(1, ramOverview.totalBytes ?? 1);
  const visibleAgents = showAllAgents
    ? ramOverview.topAgents
    : ramOverview.topAgents.slice(0, 8);
  const staleStamp =
    ramObservedAt !== null && ramObservedAt < pageOpenedAt
      ? ` · from ${formatClock(ramObservedAt)}`
      : "";

  return (
    <section
      ref={sheet}
      className="nx-ag-sheet"
      aria-label="RAM"
      data-testid="nexus-agents-ram-sheet"
    >
      <button
        type="button"
        className="nx-ag-btn is-quiet nx-ag-sheet-close"
        aria-label="Close"
        onClick={onClose}
      >
        <X aria-hidden="true" />
      </button>

      <h2 className="nx-ag-sheet-h2">RAM</h2>
      <p className="nx-ag-big-stat">
        {ramOverview.totalLabel ? (
          <>
            <b>{ramOverview.totalLabel}</b> in use by {ramOverview.topAgents.length}{" "}
            {ramOverview.topAgents.length === 1 ? "agent" : "agents"} on this computer
            {staleStamp}
          </>
        ) : (
          "No RAM reading yet."
        )}
      </p>

      {ramOverview.byHarness.map((h) => {
        const own = ramSettings?.harnesses[h.harness];
        const hasOwn = Boolean(own?.memoryHigh?.trim() || own?.memoryMax?.trim());
        const pct = h.totalRamBytes ? Math.min(100, (h.totalRamBytes / totalBytes) * 100) : 0;
        return (
          <button
            key={h.harness}
            type="button"
            className="nx-ag-line-row"
            onClick={() => onOpenHarness(h.harness)}
          >
            <HarnessMark harness={h.harness} size={18} decorative />
            <span className="nx-ag-line-copy">
              <b>{h.name}</b>
              <small>
                {hasOwn
                  ? `Own limits, ${formatGb(parseGb(own?.memoryHigh, globalHighGb))} and ${formatGb(parseGb(own?.memoryMax, globalMaxGb))}`
                  : "Limits for everyone"}
              </small>
            </span>
            <span className="nx-ag-ram-bar" aria-hidden="true">
              <BarFill percent={pct} />
            </span>
            <b className="nx-ag-line-val">{h.totalRamLabel ?? "—"}</b>
          </button>
        );
      })}

      {ramSettings ? (
        <>
          <h3 className="nx-ag-sec">Limits for everyone</h3>
          <div className="nx-ag-line-row">
            <span className="nx-ag-line-copy">
              <b>Slow down at</b>
              <small>The agent keeps working, only slower</small>
            </span>
            <span className="nx-ag-stepper">
              <button
                type="button"
                className="nx-ag-btn is-quiet is-step"
                aria-label="Less global slow down limit"
                disabled={saving || offline}
                onClick={() => void stepGlobal("high", -0.5)}
              >
                <Minus aria-hidden="true" />
              </button>
              <b>{formatGb(globalHighGb)}</b>
              <button
                type="button"
                className="nx-ag-btn is-quiet is-step"
                aria-label="More global slow down limit"
                disabled={saving || offline}
                onClick={() => void stepGlobal("high", 0.5)}
              >
                <Plus aria-hidden="true" />
              </button>
            </span>
          </div>
          <div className="nx-ag-line-row">
            <span className="nx-ag-line-copy">
              <b>Stop at</b>
              <small>The agent stops and starts again</small>
            </span>
            <span className="nx-ag-stepper">
              <button
                type="button"
                className="nx-ag-btn is-quiet is-step"
                aria-label="Less global stop limit"
                disabled={saving || offline}
                onClick={() => void stepGlobal("max", -0.5)}
              >
                <Minus aria-hidden="true" />
              </button>
              <b>{formatGb(globalMaxGb)}</b>
              <button
                type="button"
                className="nx-ag-btn is-quiet is-step"
                aria-label="More global stop limit"
                disabled={saving || offline}
                onClick={() => void stepGlobal("max", 0.5)}
              >
                <Plus aria-hidden="true" />
              </button>
            </span>
          </div>
        </>
      ) : null}

      {visibleAgents.length > 0 ? (
        <>
          <h3 className="nx-ag-sec">Who uses most</h3>
          {visibleAgents.map((agent) => {
            const own = agent.agentId ? ramSettings?.agents[agent.agentId] : undefined;
            const hasOwn = Boolean(own?.memoryHigh?.trim() || own?.memoryMax?.trim());
            return (
              <div key={agent.key} className="nx-ag-line-row">
                <span className="nx-ag-sheet-agent-face">
                  <Identicon name={agent.avatarSeed} />
                </span>
                <span className="nx-ag-line-copy">
                  <b>{agent.name}</b>
                  <small>{hasOwn ? "Own limits" : agent.harnessName}</small>
                </span>
                <b className="nx-ag-line-val">{agent.ramLabel ?? "—"}</b>
                <button
                  type="button"
                  className="nx-ag-btn"
                  disabled={offline}
                  onClick={() => openAgentMemoryFromAgentsPage(ui, agent.key)}
                >
                  Open
                </button>
              </div>
            );
          })}
          {ramOverview.topAgents.length > visibleAgents.length ? (
            <button
              type="button"
              className="nx-ag-btn is-quiet"
              onClick={() => setShowAllAgents(true)}
            >
              Show all {ramOverview.topAgents.length}
            </button>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

const EMPTY_HOOK_REQUESTS: readonly LaneHookRequest[] = [];
const NOOP_SUBSCRIBE = () => () => {};

function timelineKindLabel(event: AgentTimelineEventFact): string {
  if (event.kind === "you") return "Asked";
  if (event.kind === "file") {
    if (event.fileAction === "created") return "Created";
    if (event.fileAction === "edited") return "Edited";
    return "Read";
  }
  if (event.kind === "helper") return "Helper";
  if (event.kind === "compaction") return "Compacted";
  return "Answered";
}

function formatDrawerActivityStart(iso: string | undefined): string {
  if (!iso) return "42 hours ago";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "42 hours ago";
  const d = new Date(parsed);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const itemStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const daysAgo = Math.round((todayStart - itemStart) / 86_400_000);
  const dayLabel =
    daysAgo === 0
      ? "Today"
      : daysAgo === 1
        ? "Yesterday"
        : ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][
            d.getDay()
          ] ?? "";
  return `${dayLabel} ${formatClock(parsed)}`.trim();
}

function AgentDrawerWave({
  pageRef,
  counts,
}: {
  pageRef: React.RefObject<HTMLDivElement | null>;
  counts: readonly number[];
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const series = counts.length > 0 ? counts : Array.from({ length: 24 }, () => 0);
    const maxCount = Math.max(1, ...series);
    const ringColor = readTokenColor(pageRef.current, "--lens-agents-ring");

    const sampleAt = (pos: number) => {
      const clamped = Math.max(0, Math.min(series.length - 1, pos));
      const idx = Math.floor(clamped);
      const frac = clamped - idx;
      const smooth = frac * frac * (3 - 2 * frac);
      const a = series[idx] ?? 0;
      const b = series[idx + 1] ?? a;
      return (a + (b - a) * smooth) / maxCount;
    };

    const paint = (ts: number) => {
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (w <= 0 || h <= 0) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
      }
      const t = reducedMotion ? 0 : ts / 1000;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const layers = 26;
      ctx.lineWidth = 0.8;
      ctx.strokeStyle = ringColor;
      for (let l = 0; l < layers; l += 1) {
        const v = l / (layers - 1) - 0.5;
        ctx.beginPath();
        for (let x = 0; x <= w; x += 4) {
          const amp = sampleAt((x / w) * series.length - 0.5);
          const y =
            h / 2 +
            v * 3 * (1 + Math.sqrt(amp) * 10) * (0.75 + 0.25 * Math.cos(x / 110 - t * 0.2)) +
            Math.sin(x / 130 + t * 0.25 + v) * 2;
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.globalAlpha = 0.08 + 0.42 * Math.pow(v + 0.5, 1.4);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    };

    paint(performance.now());
    return reducedMotion ? undefined : drawWhileSeen(canvas, paint);
  }, [counts, pageRef]);

  return (
    <div className="nx-ag-wv">
      <canvas ref={canvasRef} aria-hidden="true" />
    </div>
  );
}

function AgentDetailSheet({
  ui,
  pageRef,
  row,
  ramSettings,
  offline,
  canSignIn,
  onSignIn,
  onClose,
}: {
  ui: NexusUi;
  pageRef: React.RefObject<HTMLDivElement | null>;
  row: AgentRosterRowFact;
  ramSettings: AgentMemorySettingsResponse | null;
  offline: boolean;
  canSignIn: boolean;
  onSignIn: () => void;
  onClose: () => void;
}) {
  const openChat = useOpenAgentChat(ui);
  const sheet = useSideSheet();
  const [restartConfirmOpen, setRestartConfirmOpen] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [busyAction, setBusyAction] = useState<"restart" | "stop" | "allow" | "deny" | null>(null);

  const initialTarget = useMemo<AgentChatTarget>(
    () => ({
      laneKey: "",
      agentId: row.agentId,
      sessionId: row.sessionId,
      node: row.node,
      name: row.name,
    }),
    [row.agentId, row.sessionId, row.node, row.name],
  );
  const { snapshot, member, runtime } = useAgentMemberAndRuntime(ui, initialTarget);
  const liveGatewayUrl = snapshot?.status?.gatewayUrl ?? null;

  const laneKey = useMemo(() => {
    if (!ui.sessionLaneKey) return "";
    const agentId = member?.agentId ?? row.agentId;
    const sessionId = member?.sessionId ?? row.sessionId;
    const node = row.node;
    return ui.sessionLaneKey(
      member?.name ?? row.name,
      agentId && sessionId
        ? {
            agentId,
            sessionId,
            ...(liveGatewayUrl ? { gatewayUrl: liveGatewayUrl } : {}),
            ...(node ? { node } : {}),
          }
        : undefined,
    );
  }, [ui, member?.agentId, member?.sessionId, member?.name, row.agentId, row.sessionId, row.node, row.name, liveGatewayUrl]);

  const hookLane = useMemo(() => {
    const agentId = member?.agentId ?? row.agentId;
    const sessionId = member?.sessionId ?? row.sessionId;
    if (!liveGatewayUrl || !agentId || !sessionId) return null;
    return {
      gatewayUrl: liveGatewayUrl,
      agentId,
      sessionId,
      ...(row.node ? { node: row.node } : {}),
    };
  }, [liveGatewayUrl, member?.agentId, member?.sessionId, row.agentId, row.sessionId, row.node]);

  useEffect(() => {
    if (!hookLane || !ui.hookRequests?.watchLane) return;
    return ui.hookRequests.watchLane(hookLane);
  }, [hookLane, ui.hookRequests]);

  const subscribeHooks = useCallback(
    (listener: () => void) =>
      hookLane && ui.hookRequests?.subscribe
        ? ui.hookRequests.subscribe(listener)
        : NOOP_SUBSCRIBE(),
    [hookLane, ui.hookRequests],
  );
  const readHooks = useCallback(
    () =>
      hookLane && ui.hookRequests?.forLane
        ? ui.hookRequests.forLane(hookLane)
        : EMPTY_HOOK_REQUESTS,
    [hookLane, ui.hookRequests],
  );
  const hookRequests = useSyncExternalStore(
    subscribeHooks,
    readHooks,
    () => EMPTY_HOOK_REQUESTS,
  );
  const activeRequest = useMemo(
    () => hookRequests.find((req) => req.state === "pending") ?? null,
    [hookRequests],
  );

  const activity = useAgentActivityFact(ui, row.agentId, {
    remote: row.remote,
    enabled: !row.remote && Boolean(row.agentId),
  });

  const runningAccount = useSessionRunningAccountFact(
    ui,
    runtime,
    member?.agentId ?? row.agentId,
    row.harness,
    {
      remote: row.remote,
      node: row.node,
      offline,
    },
  );
  const formattedAccount = useMemo(
    () => formatRunningAccount(runningAccount),
    [runningAccount],
  );

  const autoApproveScope = useMemo(() => {
    const agentId = member?.agentId ?? row.agentId;
    const sessionId = member?.sessionId ?? row.sessionId;
    if (row.remote || !liveGatewayUrl || !agentId || !sessionId) return null;
    return { gatewayUrl: liveGatewayUrl, agentId, sessionId };
  }, [row.remote, liveGatewayUrl, member?.agentId, member?.sessionId, row.agentId, row.sessionId]);
  const autoApprove = useAgentAutoApprove(ui.ctx, autoApproveScope);

  const timeline = useChatTimelineFact(ui, laneKey);
  const currentStep = useCurrentStepFact(ui, laneKey);
  const lastUserAsk = useMemo(() => {
    const found = timeline.find((item) => item.kind === "you");
    return found?.title ?? null;
  }, [timeline]);

  const headline = useMemo(
    () => resolveAgentDrawerHeadline({ row, currentStep, lastUserAsk }),
    [row, currentStep, lastUserAsk],
  );

  const lifecycle = useMemo(
    () =>
      resolveAgentLifecycleAvailability({
        status: snapshot?.status,
        offline,
        member,
        runtime,
      }),
    [snapshot?.status, offline, member, runtime],
  );

  const maxRamGb = useMemo(() => {
    const globalMax = parseGb(
      ramSettings?.global.memoryMax ??
        ramSettings?.defaults.memoryMax ??
        DEFAULT_AGENT_MEMORY_MAX,
      8,
    );
    const harnessOverride = ramSettings?.harnesses[row.harness]?.memoryMax;
    const agentOverride = row.agentId
      ? ramSettings?.agents[row.agentId]?.memoryMax
      : undefined;
    return parseGb(agentOverride ?? harnessOverride, globalMax);
  }, [ramSettings, row.harness, row.agentId]);

  const ramPercent =
    typeof row.ramBytes === "number" && Number.isFinite(row.ramBytes) && maxRamGb > 0
      ? Math.min(100, (row.ramBytes / (maxRamGb * 1024 ** 3)) * 100)
      : 0;

  const activityPoints = activity.points.slice(-42);
  const activityCounts = useMemo(
    () => activityPoints.map((pt) => pt.count),
    [activityPoints],
  );
  const activityTotal = useMemo(
    () => activityPoints.reduce((sum, pt) => sum + pt.count, 0),
    [activityPoints],
  );

  const autoApproveLabel = row.remote
    ? `On ${row.machine}`
    : autoApprove.setting
      ? autoApprove.setting.enabled
        ? "Says yes to everything"
        : "Asks before running tools"
      : autoApprove.failed || !autoApproveScope
        ? "View in profile"
        : "Checking…";

  const requestText = activeRequest
    ? activeRequest.method === "session/request_permission"
      ? activeRequest.toolCall.title
      : activeRequest.message
    : null;

  const handlePermissionReply = async (decision: "allow" | "deny") => {
    if (!activeRequest) return;
    setBusyAction(decision);
    try {
      await replyAgentPermissionFromAgentsPage(ui, activeRequest, decision);
    } catch (error) {
      ui.ctx?.fail?.("nexus.agent_permission_reply", error);
    } finally {
      setBusyAction(null);
    }
  };

  const handleLifecycle = async (action: "restart" | "stop") => {
    setRestartConfirmOpen(false);
    setStopConfirmOpen(false);
    setBusyAction(action);
    try {
      if (action === "restart") await restartAgentFromAgentsPage(ui, row.key);
      else await stopAgentFromAgentsPage(ui, row.key);
    } catch (error) {
      ui.ctx?.fail?.(`nexus.agent_${action}`, error);
    } finally {
      setBusyAction(null);
    }
  };

  const recentEvents = timeline.slice(0, 5);

  return (
    <section
      ref={sheet}
      className="nx-ag-sheet"
      aria-label={row.displayName}
      data-testid="nexus-agents-agent-sheet"
    >
      <button
        type="button"
        className="nx-ag-btn is-quiet nx-ag-sheet-close"
        aria-label="Close"
        onClick={onClose}
      >
        <X aria-hidden="true" />
      </button>

      <div className="nx-ag-agent-head">
        <span className="nx-ag-agent-face">
          <Identicon name={row.avatarSeed} />
        </span>
        <div className="nx-ag-agent-id">
          <h2>{row.displayName}</h2>
          <p className="nx-ag-agent-status">
            <i className="nx-ag-dot" data-state={row.stateGroup} aria-hidden="true"><Rings when={row.stateGroup} of={row.key} /></i>
            {!offline && row.remote && row.unreachable && row.node ? (
              <button
                type="button"
                className="nx-machine-link"
                data-testid={`nexus-agents-drawer-unreachable-${row.name}`}
                onClick={() => openMachineInSettingsCommand(ui, row.node!)}
              >
                {remoteMachineUnreachableLabel(row.node)}
              </button>
            ) : (
              <span>{row.statusLabel}</span>
            )}
          </p>
          <p className="nx-ag-agent-meta">
            {[row.roleLabel, row.harnessName, row.machine].filter(Boolean).join(", ")}
          </p>
        </div>
      </div>

      <div className="nx-ag-sheet-go">
        {!offline && row.signInRequired && canSignIn ? (
          <button type="button" className="nx-ag-btn is-key" onClick={onSignIn}>
            <LogIn aria-hidden="true" />
            Sign in
          </button>
        ) : null}
        <button
          type="button"
          className={`nx-ag-btn${activeRequest || row.signInRequired ? "" : " is-key"}`}
          onClick={() => openChat(row.key)}
        >
          Open chat
        </button>
        {row.canOpenProfile ? (
          <button
            type="button"
            className="nx-ag-btn"
            onClick={() => openAgentProfileFromAgentsPage(ui, row.key)}
          >
            Profile
          </button>
        ) : null}
        {lifecycle.authorized && lifecycle.canRestart ? (
          <Popover open={restartConfirmOpen} onOpenChange={setRestartConfirmOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="nx-ag-btn is-quiet"
                aria-label="Restart"
                title="Restart"
                disabled={busyAction !== null}
              >
                <RefreshCw aria-hidden="true" />
              </button>
            </PopoverTrigger>
            <PopoverContent className="nx-ag-confirm-pop" align="start" sideOffset={6}>
              <button
                type="button"
                className="nx-ag-popover-item"
                onClick={() => void handleLifecycle("restart")}
              >
                <span>Restart now</span>
              </button>
            </PopoverContent>
          </Popover>
        ) : null}
        {lifecycle.authorized && lifecycle.canStop ? (
          <Popover open={stopConfirmOpen} onOpenChange={setStopConfirmOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="nx-ag-btn is-quiet"
                aria-label="Stop"
                title="Stop"
                disabled={busyAction !== null}
              >
                <Square aria-hidden="true" />
              </button>
            </PopoverTrigger>
            <PopoverContent className="nx-ag-confirm-pop" align="start" sideOffset={6}>
              <button
                type="button"
                className="nx-ag-popover-item"
                onClick={() => void handleLifecycle("stop")}
              >
                <span>Stop it</span>
              </button>
            </PopoverContent>
          </Popover>
        ) : null}
      </div>

      {activeRequest && requestText ? (
        <div className="nx-ag-askb" data-testid="nexus-agents-agent-ask">
          <p>{requestText}</p>
          <div className="nx-ag-sheet-go">
            {activeRequest.method === "session/request_permission" ? (
              <>
                <button
              type="button"
              className="nx-ag-btn is-key"
              disabled={busyAction !== null}
              onClick={() => void handlePermissionReply("allow")}
            >
              Allow once
            </button>
            <button
              type="button"
              className="nx-ag-btn"
              disabled={busyAction !== null}
              onClick={() => void handlePermissionReply("deny")}
            >
              Don&apos;t allow
            </button>
              </>
            ) : (
              <button
                type="button"
                className="nx-ag-btn is-key"
                onClick={() => openChat(row.key)}
              >
                Answer in the chat
              </button>
            )}
          </div>
        </div>
      ) : headline ? (
        <p className="nx-ag-sheet-lead">{headline}</p>
      ) : null}

      {row.remote ? (
        <p className="nx-ag-sheet-note">Activity is kept on {row.machine}.</p>
      ) : (
        <>
          <AgentDrawerWave pageRef={pageRef} counts={activityCounts} />
          <div className="nx-ag-ends">
            <span>{formatDrawerActivityStart(activityPoints[0]?.start)}</span>
            <span>
              {activity.status === "loading"
                ? "Checking activity…"
                : activity.status === "ready"
                  ? activityTotal > 0
                    ? `${activityTotal} ${activityTotal === 1 ? "message" : "messages"}`
                    : "Nothing in the last 42 hours"
                  : "Activity unavailable"}
            </span>
            <span>Now</span>
          </div>
        </>
      )}

      <div className="nx-ag-facts-grid">
        <div>
          <small>Project</small>
          <span>{row.project ?? "None"}</span>
        </div>
        <div>
          <small>Account</small>
          <button
            type="button"
            title="Change the account"
            onClick={() => (member?.agentId && !row.remote
              ? setSwitchingAccount(true)
              : openProviderManagementFromAgentsPage(ui, row.agentId))}
          >
            {formattedAccount.text}
          </button>
          {formattedAccount.nextStart ? (
            <span className="nx-ag-next-start">{formattedAccount.nextStart}</span>
          ) : null}
          {switchingAccount && member ? (
            <AgentAccountSwitch ui={ui} member={member} onClose={() => setSwitchingAccount(false)} />
          ) : null}
        </div>
        <div>
          <small>RAM</small>
          {row.ramLabel ? (
            <>
              {!row.remote && row.agentId ? (
                <button
                  type="button"
                  onClick={() => openAgentMemoryFromAgentsPage(ui, row.key)}
                >
                  {row.ramLabel} of {formatGb(maxRamGb)}
                </button>
              ) : (
                <span>
                  {row.ramLabel} of {formatGb(maxRamGb)}
                </span>
              )}
              <div className="nx-ag-mem" aria-hidden="true">
                <BarFill percent={ramPercent} />
              </div>
            </>
          ) : (
            <span>No reading</span>
          )}
        </div>
        <div>
          <small>May do without asking</small>
          {row.canOpenProfile ? (
            <button
              type="button"
              onClick={() => openAgentProfileFromAgentsPage(ui, row.key)}
            >
              {autoApproveLabel}
            </button>
          ) : (
            <span>{autoApproveLabel}</span>
          )}
        </div>
      </div>

      {recentEvents.length > 0 ? (
        <>
          <h3 className="nx-ag-sec">Last things</h3>
          {recentEvents.map((event) => (
            <div key={event.id} className="nx-ag-ev">
              <span className="nx-ag-ev-time">{formatClock(event.when)}</span>
              <span className="nx-ag-ev-title" title={event.title}>
                {event.title}
              </span>
              <span className="nx-ag-ev-kind">{timelineKindLabel(event)}</span>
            </div>
          ))}
        </>
      ) : null}
    </section>
  );
}

/** The headings of the list and the agents under them. */
const linesIn = (list: HTMLElement) => list.querySelectorAll<HTMLElement>(":scope > :not(div), :scope > div > *");

export function AgentsPageDeco({ ui }: { ui: NexusUi }) {
  const openChat = useOpenAgentChat(ui);
  const pageRef = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [signInTarget, setSignInTarget] = useState<SignInTarget | null>(null);
  const [moreComputersOpen, setMoreComputersOpen] = useState(false);

  useLayoutEffect(() => {
    const el = pageRef.current;
    if (!el) return;
    const check = () => setNarrow((el.clientWidth || 1200) < 900);
    check();
    if (typeof ResizeObserver === "undefined") return;
    const obs = new ResizeObserver(check);
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  const vm = useAgentsPage(ui, { narrow });
  const phone = usePhoneLayout();
  const { setViewMode } = vm;
  // The phone has the list only, and its search and filters belong to that.
  useEffect(() => { if (phone) setViewMode("list"); }, [phone, setViewMode]);
  const [only, setOnly] = useState<AgentsPart | null>(null);
  const {
    offline,
    loading,
    rosterError,
    effectiveViewMode,
    query,
    selectedMachine,
    selectedHarness,
    expandedProject,
    activeAgentKey,
    activeHarnessSheet,
    ramSheetOpen,
    rows,
    summary,
    ramSettings,
    ramObservedAt,
    pageOpenedAt,
  } = vm;

  const signInHost = useMemo(() => signInHostFromUi(ui), [ui]);

  usePhonePreview(phone && !!activeAgentKey, () => vm.setActiveAgentKey(null));
  usePhonePreview(phone && !!activeHarnessSheet, () => vm.setActiveHarnessSheet(null));
  usePhonePreview(phone && ramSheetOpen, () => vm.setRamSheetOpen(false));

  // Escape closes open sheet or expanded project cluster, respecting defaultPrevented
  useEffect(() => {
    if (!activeAgentKey && !activeHarnessSheet && !ramSheetOpen && !expandedProject) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (activeAgentKey) vm.setActiveAgentKey(null);
      else if (ramSheetOpen) vm.setRamSheetOpen(false);
      else if (activeHarnessSheet) vm.setActiveHarnessSheet(null);
      else if (expandedProject) vm.setExpandedProject(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeAgentKey, activeHarnessSheet, ramSheetOpen, expandedProject, vm]);

  // One part of the agents, chosen in the rail. It is a list, whatever the page showed before.
  const parts = useAgentsParts(ui, rows, offline);
  const choosePart = (part: AgentsPart | null) => {
    setOnly(part);
    vm.setQuery("");
    vm.setSelectedHarness(null);
    vm.setSelectedMachine(null);
    if (part) vm.setViewMode("list");
  };
  const part = only && effectiveViewMode === "list" && !query ? parts.find((entry) => entry.id === only) ?? null : null;

  const activeAgentRow = useMemo(
    () => (activeAgentKey ? rows.find((r) => r.key === activeAgentKey) ?? null : null),
    [activeAgentKey, rows],
  );

  const overflowComputers = useMemo(
    () => summary.computers.slice(3),
    [summary.computers],
  );

  const activeHarnessSummary = useMemo(
    () =>
      activeHarnessSheet
        ? summary.usedHarnesses.find((h) => h.harness === activeHarnessSheet) ?? null
        : null,
    [activeHarnessSheet, summary.usedHarnesses],
  );

  const activeHarnessRows = useMemo(
    () =>
      activeHarnessSheet
        ? rows.filter((r) => r.harness === activeHarnessSheet)
        : [],
    [activeHarnessSheet, rows],
  );

  const machineFilteredRows = useMemo(
    () =>
      selectedMachine
        ? rows.filter((r) => r.machine === selectedMachine)
        : rows,
    [rows, selectedMachine],
  );

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      vm.setQuery("");
      return;
    }
    if (event.key !== "Enter") return;
    const first =
      summary.searchResults?.[0] ?? summary.listGroups[0]?.visibleRows[0] ?? null;
    if (first) vm.setActiveAgentKey(first.key);
  };

  const listRef = useRef<HTMLDivElement>(null);
  const renderRowWork = (row: AgentRosterRowFact) => {
    if (row.compacting) {
      return (
        <span className="nx-ag-rw-work">
          <CompactElapsed since={row.compactingSince} />
          {row.waitingCount > 0
            ? `, ${row.waitingCount} ${row.waitingCount === 1 ? "message waits" : "messages wait"}`
            : ""}
        </span>
      );
    }
    if (!offline && row.signInRequired) {
      const canOfferSignIn = Boolean(signInHost && !row.remote && row.agentId);
      return (
        <>
          <span className="nx-ag-rw-work">Signed out</span>
          {canOfferSignIn ? (
            <button
              type="button"
              className="nx-ag-signin-btn"
              onClick={(event) => {
                event.stopPropagation();
                setSignInTarget({
                  harness: row.harness,
                  agentId: row.agentId ?? undefined,
                });
              }}
            >
              <LogIn aria-hidden="true" />
              Sign in
            </button>
          ) : null}
        </>
      );
    }
    if (!offline && row.unreachable) {
      if (row.remote && row.node) {
        const node = row.node;
        return (
          <span
            role="link"
            tabIndex={0}
            className="nx-ag-rw-work nx-machine-link"
            data-testid={`nexus-agents-unreachable-${row.name}`}
            title={`Open ${node} in Settings`}
            onClick={(event) => {
              event.stopPropagation();
              openMachineInSettingsCommand(ui, node);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                openMachineInSettingsCommand(ui, node);
              }
            }}
          >
            {remoteMachineUnreachableLabel(node)}
          </span>
        );
      }
      return <span className="nx-ag-rw-work">Not responding</span>;
    }
    if (row.currentWork) {
      return <span className="nx-ag-rw-work">{row.currentWork}</span>;
    }
    if (row.stateGroup === "offline") {
      return <span className="nx-ag-rw-work is-muted">Offline</span>;
    }
    return <span className="nx-ag-rw-work is-muted" />;
  };

  const renderListRow = (row: AgentRosterRowFact) => {
    const rowButton = (
      <button
        key={row.key}
        type="button"
        className="nx-ag-rw"
        data-agent={row.key}
        data-state={row.stateGroup}
        data-sign-in={!offline && row.signInRequired ? "true" : undefined}
        onClick={() => vm.setActiveAgentKey(row.key)}
      >
        <span className="nx-ag-rw-face">
          <Identicon name={row.avatarSeed} />
        </span>
        <span className="nx-ag-rw-c1">
          <span className="nx-ag-rw-name">{row.displayName}</span>
          {row.roleLabel ? (
            <span className="nx-ag-rw-role">{row.roleLabel}</span>
          ) : null}
        </span>
        <span className="nx-ag-rw-c2">{renderRowWork(row)}</span>
        <AgentSparkline ui={ui} row={row} />
        <span className="nx-ag-rw-c3">
          <HarnessMark harness={row.harness} size={16} decorative />
          <span>{row.harnessName}</span>
        </span>
        <span className="nx-ag-rw-c4">{row.project ?? ""}</span>
        <span className="nx-ag-rw-c5">{row.machine}</span>
        <span className="nx-ag-rw-c6">
          <i className="nx-ag-dot" data-state={row.stateGroup} aria-hidden="true"><Rings when={row.stateGroup} of={row.key} /></i>
        </span>
      </button>
    );
    if (!row.remote || !row.node) return rowButton;
    const node = row.node;
    return (
      <ContextMenu key={row.key}>
        <ContextMenuTrigger asChild>{rowButton}</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={() => openChat(row.key)}>
            Open chat
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => openMachineInSettingsCommand(ui, node)}>
            {`Open ${node} in Settings`}
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    );
  };

  const pageParts: AgentsParts = {
    Subtitle: <p className="nx-ag-subtitle">
      {offline ? (
        <span>Showing saved agents.</span>
      ) : rosterError && rows.length === 0 ? (
        <span>Could not read agents.</span>
      ) : (
        <>
          <span>
            {summary.counts.working} working
            {summary.counts.waiting > 0 ? ", " : ""}
            {summary.counts.waiting > 0 ? (
              <button
                type="button"
                className="nx-ag-wait-btn"
                onClick={() => {
                  vm.setQuery("");
                  vm.setSelectedHarness(null);
                  vm.setSelectedMachine(null);
                  vm.setViewMode("list");
                }}
              >
                {summary.counts.waiting}{" "}
                {summary.counts.waiting === 1 ? "waits for you" : "wait for you"}
              </button>
            ) : null}
          </span>
          {summary.ramOverview.available && summary.ramOverview.totalLabel ? (
            <button
              type="button"
              className="nx-ag-pill-btn"
              data-testid="nexus-agents-ram-btn"
              onClick={() => {
                vm.setActiveHarnessSheet(null);
                vm.setRamSheetOpen(true);
              }}
            >
              {summary.ramOverview.totalLabel} RAM
            </button>
          ) : null}
          {effectiveViewMode === "places" && overflowComputers.length > 0 ? (
            <Popover open={moreComputersOpen} onOpenChange={setMoreComputersOpen}>
              <PopoverTrigger asChild>
                <button type="button" className="nx-ag-pill-btn">
                  {overflowComputers.length} more{" "}
                  {overflowComputers.length === 1 ? "computer" : "computers"}
                  <ChevronDown aria-hidden="true" />
                </button>
              </PopoverTrigger>
              <PopoverContent className="nx-ag-popover" align="start" sideOffset={6}>
                {overflowComputers.map((comp) => (
                  <button
                    key={comp.machine}
                    type="button"
                    className="nx-ag-popover-item"
                    onClick={() => {
                      setMoreComputersOpen(false);
                      vm.showAllForMachine(comp.machine);
                    }}
                  >
                    <span>{comp.machine}</span>
                    <b>{comp.totalCount}</b>
                  </button>
                ))}
              </PopoverContent>
            </Popover>
          ) : null}
        </>
      )}
    </p>,
    Views: <div className="nx-ag-vw" role="group" aria-label="View">
      <button
        type="button"
        aria-label="Places"
        title="Places"
        aria-pressed={effectiveViewMode === "places"}
        onClick={() => {
          vm.setQuery("");
          vm.setSelectedHarness(null);
          vm.setSelectedMachine(null);
          vm.setViewMode("places");
        }}
      >
        <Compass aria-hidden="true" />
        Places
      </button>
      <button
        type="button"
        aria-label="List"
        title="List"
        aria-pressed={effectiveViewMode === "list"}
        onClick={() => vm.setViewMode("list")}
      >
        <List aria-hidden="true" />
        List
      </button>
    </div>,
    Find: <label className="nx-ag-find">
      <Search aria-hidden="true" />
      <input
        type="text"
        value={query}
        placeholder="Find an agent"
        aria-label="Find an agent"
        onChange={(e) => vm.setQuery(e.currentTarget.value)}
        onKeyDown={handleSearchKeyDown}
      />
    </label>,
    New: <button
      type="button"
      className="nx-ag-btn is-key"
      disabled={offline}
      onClick={() => openNewAgentFromAgentsPage(ui)}
    >
      <Plus aria-hidden="true" />
      New agent
    </button>,
    // Why there is nobody to show.
    Nobody: rows.length === 0 && loading ? (
      <PageComing shape="cards" label="Loading agents…" />
    ) : rows.length === 0 ? (
      <div className="nx-ag-empty-pane">
        <div>
          <h2>
            {rosterError
              ? "Could not read the agent list"
              : offline
                ? "Nexus is offline"
                : "No agents yet"}
          </h2>
          <p>
            {rosterError
              ? rosterError
              : offline
                ? "Reconnect to see your agents."
                : "Start an agent on this computer to see it here."}
          </p>
          {rosterError ? (
            <button
              type="button"
              className="nx-ag-btn"
              onClick={() => void refreshAgentsPage(ui)}
            >
              Try again
            </button>
          ) : null}
        </div>
      </div>) : null,
    List: <>
      <div className="nx-ag-pf" role="group" aria-label="Program">
        {selectedMachine ? (
          <button
            type="button"
            className="is-machine-chip"
            aria-label={`Only ${selectedMachine}, press to remove`}
            onClick={() => vm.setSelectedMachine(null)}
          >
            <Monitor aria-hidden="true" />
            <span>{selectedMachine}</span>
            <X aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          aria-pressed={!selectedHarness}
          onClick={() => vm.setSelectedHarness(null)}
        >
          <span>All</span>
          <b>{machineFilteredRows.length}</b>
        </button>
        {summary.usedHarnesses.map((item) => {
          const count = machineFilteredRows.filter(
            (r) => r.harness === item.harness,
          ).length;
          return (
            <button
              key={item.harness}
              type="button"
              aria-pressed={selectedHarness === item.harness}
              onClick={() => vm.setSelectedHarness(item.harness)}
            >
              <HarnessMark harness={item.harness} size={15} decorative />
              <span>{item.name}</span>
              <b>{count}</b>
            </button>
          );
        })}
      </div>

      <div ref={listRef} className="nx-ag-tb" data-testid="nexus-agents-list">
        {part ? (
          part.rows.length ? <>
            <h3>{part.label}<span>{part.rows.length}</span></h3>
            {part.rows.map(renderListRow)}
          </> : <p className="nx-ag-none">{part.empty}</p>
        ) : summary.searchResults ? (
          summary.searchResults.length > 0 ? (
            <>
              <h3>{summary.searchResults.length} found</h3>
              {summary.searchResults.map(renderListRow)}
            </>
          ) : (
            <p className="nx-ag-none">
              Nobody found. Search looks at names, roles, programs, projects and what each is
              doing.
            </p>
          )
        ) : summary.listGroups.length > 0 ? (
          summary.listGroups.map((group) => (
            <div key={group.group}>
              <h3>
                {group.label}
                <span>{group.totalCount}</span>
              </h3>
              {group.visibleRows.map(renderListRow)}
              {group.foldedCount > 0 ? (
                <button
                  type="button"
                  className="nx-ag-more-btn"
                  onClick={() => vm.expandGroup(group.group)}
                >
                  Show all {group.totalCount}
                </button>
              ) : null}
            </div>
          ))
        ) : (
          <p className="nx-ag-none">No agent runs on this program yet.</p>
        )}
      </div>
      <StackMotion within={listRef} wave="groups" comes="fades" pieces={linesIn} nameOf={(line) => line.dataset.agent}
        list={[part?.id, query, selectedHarness, selectedMachine].join("\n")}
        stamp={(part ? [{ group: part.id, rows: part.rows }]
          : summary.searchResults ? [{ group: "found", rows: summary.searchResults }]
            : summary.listGroups.map(({ group, visibleRows }) => ({ group, rows: visibleRows })))
          .map(({ group, rows: shownRows }) => [group, ...shownRows.map(({ key }) => key)].join(" ")).join("\n")} />
    </>,
  };
  const shown = (row: AgentRosterRowFact) => ({
    key: row.key, name: row.name, seed: row.avatarSeed, state: row.stateGroup, status: row.statusLabel, open: () => vm.setActiveAgentKey(row.key),
    says: row.compacting ? "Compacting" : !offline && row.signInRequired ? "Signed out" : !offline && row.unreachable ? "Not responding" : row.currentWork ?? row.statusLabel,
  });
  const computers = summary.computers.slice(0, 3).map((place) => {
    const cluster = place.isLocal && expandedProject ? place.clusters.find((one) => one.id === expandedProject) ?? null : null;
    const agents = cluster
      ? rows.filter((row) => cluster.agentKeys.includes(row.key)).sort((a, b) => PLACE_IN_LINE[a.stateGroup] - PLACE_IN_LINE[b.stateGroup]).slice(0, 18)
      : place.shownFaces;
    return {
      name: place.machine, here: place.isLocal, count: place.totalCount, agents: agents.map(shown),
      showAll: () => vm.showAllForMachine(place.machine),
      projects: place.clusters.map(({ id, label, count, workingCount, waitingCount }) => ({ id, name: label, count, working: workingCount, waiting: waitingCount, open: () => vm.setExpandedProject(id) })),
      project: cluster && { name: cluster.label, count: cluster.count, back: () => vm.setExpandedProject(null) },
    };
  });
  const sheets = <>
      {activeAgentRow ? (
        <WindowSide id="agent" label="Agent" asked={vm.sideAsks}>
          <AgentDetailSheet
            ui={ui}
            pageRef={pageRef}
            row={activeAgentRow}
            ramSettings={ramSettings}
            offline={offline}
            canSignIn={Boolean(signInHost && !activeAgentRow.remote && activeAgentRow.agentId)}
            onSignIn={() =>
              setSignInTarget({
                harness: activeAgentRow.harness,
                agentId: activeAgentRow.agentId ?? undefined,
              })
            }
            onClose={() => vm.setActiveAgentKey(null)}
          />
        </WindowSide>
      ) : null}

      {activeHarnessSummary ? (
        <WindowSide id="harness" label="Harness" asked={vm.sideAsks}>
          <HarnessPullOverSheet
            ui={ui}
            harnessItem={activeHarnessSummary}
            harnessRows={activeHarnessRows}
            ramSettings={ramSettings}
            ramObservedAt={ramObservedAt}
            pageOpenedAt={pageOpenedAt}
            offline={offline}
            onClose={() => vm.setActiveHarnessSheet(null)}
            onShowInList={() => vm.showInListForHarness(activeHarnessSummary.harness)}
            onOpenRamOverview={() => vm.setRamSheetOpen(true)}
            onSelectAgent={(key) => vm.setActiveAgentKey(key)}
          />
        </WindowSide>
      ) : null}

      {ramSheetOpen ? (
        <WindowSide id="ram" label="RAM" asked={vm.sideAsks}>
          <RamOverviewSheet
            ui={ui}
            ramOverview={summary.ramOverview}
            ramSettings={ramSettings}
            ramObservedAt={ramObservedAt}
            pageOpenedAt={pageOpenedAt}
            offline={offline}
            onClose={() => vm.setRamSheetOpen(false)}
            onOpenHarness={(harness) => {
              vm.setRamSheetOpen(false);
              vm.setActiveHarnessSheet(harness);
            }}
          />
        </WindowSide>
      ) : null}

      {signInTarget && signInHost ? (
        <AccountSignInDialog
          host={signInHost}
          target={signInTarget}
          onClose={() => setSignInTarget(null)}
        />
      ) : null}
  </>;
  if (phone) return (
    <div ref={pageRef} className="nx-ag-page">
      <PhoneAgents vm={vm} line={pageParts.Subtitle} nobody={pageParts.Nobody} says={(row) => shown(row).says} start={offline ? undefined : () => openNewAgentFromAgentsPage(ui)}
        before={offline && <GatewayOfflineMark phone={vm.phoneGatewayOff} onRetry={() => refreshAgentsPage(ui)} />} />
      {sheets}
    </div>
  );
  return (
    <div
      ref={pageRef}
      className="nx-ag-page"
      data-testid="nexus-agents"
    >
      <WindowList kind="lists" label="Agents">
        <RailLines label="Agents">
          <RailLine label="All" count={rows.length} current={!part} onOpen={() => choosePart(null)} />
          {parts.map((entry) => (entry.rows.length || entry.id !== "waiting" ? (
            <RailLine key={entry.id} label={entry.label} count={entry.rows.length} current={part?.id === entry.id} onOpen={() => choosePart(entry.id)} />
          ) : null))}
        </RailLines>
      </WindowList>
      {offline ? (
        <div className="nx-ag-offline-bar">
          <GatewayOfflineMark phone={vm.phoneGatewayOff} onRetry={() => refreshAgentsPage(ui)} />
        </div>
      ) : null}

      <PageMotion page={effectiveViewMode} />
      <AgentsPlace parts={pageParts} given={{
        places: effectiveViewMode === "places", computers, nobody: rows.length === 0,
        programs: summary.usedHarnesses.map(({ harness, name, agentCount }) => ({ id: harness, name, count: agentCount, open: () => vm.setActiveHarnessSheet(harness) })),
      }}>
        <header className="nx-ag-hd">
          <h1>Agents</h1>
          {pageParts.Subtitle}
          {pageParts.Views}
          {pageParts.Find}
          {pageParts.New}
        </header>

      {pageParts.Nobody ?? (effectiveViewMode === "places" ? (
        <PlacesCanvasView
          pageRef={pageRef}
          computers={summary.computers}
          usedHarnesses={summary.usedHarnesses}
          allRows={rows}
          expandedProject={expandedProject}
          onSelectAgent={(key) => vm.setActiveAgentKey(key)}
          onSelectHarness={(harness) => vm.setActiveHarnessSheet(harness)}
          onExpandProject={vm.setExpandedProject}
          onShowAllForMachine={vm.showAllForMachine}
        />
        ) : pageParts.List)}
      </AgentsPlace>

      {sheets}
    </div>
  );
}

export { LOCAL_MACHINE_LABEL };
