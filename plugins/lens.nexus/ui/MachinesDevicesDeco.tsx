/**
 * Settings > Machines and Devices — Obsidian Deco surface.
 *
 * Purely presentational component wired strictly to `useMachinesDevices`.
 * Supports Map (orbital geometry + animated LineFigure waves), Cards (hero +
 * Way in + Devices + Machines + You), List (split master-detail), and slide-over
 * sheets for pending approvals, way-in policy editing, device/machine details,
 * passkeys, removed devices, and pairing/linking.
 *
 * Invite codes, pairing tokens, and secret addresses live strictly inside local
 * sheet input state, are cleared on close/unmount, and never reach any store,
 * notice, log, or toast.
 */

import { PageMotion } from "@/ui/design/motion/PageMotion";
import { useSideSheet } from "@/ui/design/motion/useSideSheet";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronRight,
  Globe,
  KeyRound,
  LayoutGrid,
  List,
  Monitor,
  Network,
  Plus,
  Search,
  Server,
  ShieldCheck,
  Smartphone,
  Upload,
  Waypoints,
  X,
} from "lucide-react";
import { useSettingsLook } from "@/ui/design/patterns/settingRows";
import { DevicesRemoteAccessView } from "./components/DevicesRemoteAccessView";
import { LineFigure, type LineSheet } from "@/ui/design/primitives/display/LineFigure";
import type { DeviceKind, DeviceScope } from "./devicesApi";
import {
  REACH_WAY_SPECS,
  type LinkedMachineRowModel,
  type MachinesDevicesViewModel,
  type PairedDeviceRowModel,
  type PendingDeviceRequestModel,
  type ReachWayKind,
} from "./machinesDevicesModel";
import { Avatar } from "./components/NexusDirectory";
import { InviteComputer } from "./linking/InviteComputer";
import { JoinComputer } from "./linking/JoinComputer";
import { OpenTheWay, PanelHead, useSeenChoice, WhoTheySee } from "./linking/linkParts";
import {
  isLocalGatewayUnavailableError,
  LOCAL_GATEWAY_NEEDED_MESSAGE,
  sanitizeReachError,
} from "./machinesDevicesCommands";
import { PairPhone } from "./linking/PairPhone";
import { useNexusSnapshot } from "./hooks";
import type { NexusUi } from "./runtime";
import {
  useMachinesDevices,
  type MachinesDevicesHookActions,
  type MachinesDevicesHookState,
  type MachinesDevicesSelectionKey,
} from "./useMachinesDevices";
import "./machinesDevicesDeco.css";

function DeviceIcon({ kind }: { kind: DeviceKind }) {
  if (kind === "browser") return <Globe size={18} aria-hidden="true" />;
  return <Smartphone size={18} aria-hidden="true" />;
}

function HeroWave() {
  const draw = useCallback(({ ctx, width: w, height: h, time: t, ink }: LineSheet) => {
    if (w <= 40 || h <= 20) return;
    const mid = h * 0.5;
    const splitX = w * 0.62;
    const x0 = w * 0.38;
    const x1 = w - 24;
    // Vertical gate divider
    ctx.save();
    ctx.strokeStyle = ink;
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(splitX, h * 0.16);
    ctx.lineTo(splitX, h * 0.41);
    ctx.moveTo(splitX, h * 0.59);
    ctx.lineTo(splitX, h * 0.84);
    ctx.stroke();
    ctx.restore();

    for (let l = 0; l < 9; l += 1) {
      const z = l / 8;
      // Incoming wave from left toward gate
      ctx.beginPath();
      for (let x = x0; x <= splitX - 10; x += 2) {
        const u = (x - x0) / Math.max(1, splitX - 10 - x0);
        const y =
          mid +
          h * 0.24 * u * (1 - z * 0.82) * Math.sin(x * 0.032 + z * 1.3 - t * 0.45);
        if (x === x0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.save();
      ctx.strokeStyle = ink;
      ctx.globalAlpha = 0.28 * (1 - z * 0.68);
      ctx.lineWidth = l === 0 ? 1.1 : 0.7;
      ctx.stroke();
      ctx.restore();

      // Outgoing wave to right of gate
      ctx.beginPath();
      for (let x = splitX + 10; x <= x1; x += 2) {
        const u = (x - (splitX + 10)) / Math.max(1, x1 - (splitX + 10));
        const env = Math.sin(u * Math.PI);
        const y =
          mid +
          h * 0.3 * env * (1 - z * 0.82) * Math.sin(x * 0.025 + z * 1.5 - t * 0.38);
        if (x === splitX + 10) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.save();
      ctx.strokeStyle = ink;
      ctx.globalAlpha = 0.34 * (1 - z * 0.68);
      ctx.lineWidth = l === 0 ? 1.15 : 0.7;
      ctx.stroke();
      ctx.restore();
    }
  }, []);
  return <LineFigure draw={draw} className="nx-md-hero-wave" />;
}

type PositionedItem = Readonly<{
  key: MachinesDevicesSelectionKey;
  xPct: number;
  yPct: number;
  connected: boolean;
  warn: boolean;
  side: "left" | "right";
}>;

function MapFigure({
  items,
  doorEnabled,
}: {
  items: readonly PositionedItem[];
  doorEnabled: boolean;
}) {
  const draw = useCallback(
    ({ ctx, width: w, height: h, time: t, ink, canvas }: LineSheet) => {
      if (w <= 40 || h <= 40) return;
      const cx = w * 0.5;
      const cy = h * 0.5;
      const ringR = Math.min(w * 0.25, h * 0.37, 220);
      const polyR = ringR * 0.64;
      const styles = getComputedStyle(canvas);
      const warnColor =
        styles.getPropertyValue("--lens-reach-warn").trim() || ink;

      // Concentric twisted pentagon web around "This computer"
      const sides = 5;
      for (let layer = 0; layer < 20; layer += 1) {
        const frac = layer / 19;
        const r = polyR * (0.46 + frac * 0.56);
        const rot = -Math.PI / 2 + frac * 0.58 + t * 0.02;
        ctx.beginPath();
        for (let s = 0; s <= sides; s += 1) {
          const ang = rot + (s * Math.PI * 2) / sides;
          const px = cx + Math.cos(ang) * r;
          const py = cy + Math.sin(ang) * r;
          if (s === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.save();
        ctx.strokeStyle = ink;
        ctx.globalAlpha = 0.08 + frac * 0.14;
        ctx.lineWidth = 0.8;
        ctx.stroke();
        ctx.restore();
      }

      // Outer orbital ring
      ctx.save();
      ctx.strokeStyle = ink;
      ctx.globalAlpha = 0.22;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.arc(cx, cy, ringR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();

      // Doorway hub coordinate on the left side of the orbital ring
      const doorX = cx - ringR;
      const doorY = cy;

      // Vertical doorway gate ticks above and below the doorway icon
      ctx.save();
      ctx.strokeStyle = ink;
      ctx.globalAlpha = 0.72;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(doorX, doorY - 40);
      ctx.lineTo(doorX, doorY - 22);
      ctx.moveTo(doorX, doorY + 22);
      ctx.lineTo(doorX, doorY + 40);
      ctx.stroke();
      ctx.restore();

      // Wave between doorway and center computer
      if (doorEnabled) {
        for (let l = 0; l < 5; l += 1) {
          const z = l / 4;
          ctx.beginPath();
          for (let step = 0; step <= 28; step += 1) {
            const u = step / 28;
            const px = doorX + 20 + (cx - polyR * 0.86 - (doorX + 20)) * u;
            const env = Math.sin(u * Math.PI);
            const py =
              doorY +
              (cy - doorY) * u +
              env * 10 * (1 - z * 0.75) * Math.sin(u * 6.5 + z * 1.4 - t * 1.4);
            if (step === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.save();
          ctx.strokeStyle = ink;
          ctx.globalAlpha = 0.42 * (1 - z * 0.65);
          ctx.lineWidth = l === 0 ? 1.15 : 0.75;
          ctx.stroke();
          ctx.restore();
        }
      }

      // Connections for each positioned device & machine
      for (const item of items) {
        const ix = (item.xPct / 100) * w;
        const iy = (item.yPct / 100) * h;
        const endX = item.side === "left" ? ix + 24 : ix - 24;
        const endY = iy - 16;
        const startX =
          item.side === "left"
            ? doorX - 20
            : cx + Math.cos(Math.atan2(endY - cy, endX - cx)) * ringR;
        const startY =
          item.side === "left"
            ? doorY
            : cy + Math.sin(Math.atan2(endY - cy, endX - cx)) * ringR;
        const ctrlX = (startX + endX) * 0.5;
        const ctrlY = (startY + endY) * 0.5 - (item.side === "left" ? 18 : -16);

        ctx.save();
        ctx.strokeStyle = item.warn ? warnColor : ink;
        if (item.connected) {
          // Multi-strand flowing ribbon bundle along the Bezier tie
          const dx = endX - startX;
          const dy = endY - startY;
          const len = Math.hypot(dx, dy) || 1;
          const nx = -dy / len;
          const ny = dx / len;
          const strands = 4;
          for (let s = 0; s < strands; s += 1) {
            const z = s / (strands - 1);
            ctx.beginPath();
            for (let step = 0; step <= 30; step += 1) {
              const u = step / 30;
              const inv = 1 - u;
              const bx = inv * inv * startX + 2 * inv * u * ctrlX + u * u * endX;
              const by = inv * inv * startY + 2 * inv * u * ctrlY + u * u * endY;
              const env = Math.sin(u * Math.PI);
              const wave =
                env *
                (7.5 * (1 - z * 0.55)) *
                Math.sin(u * 5.2 + z * 1.9 - t * 1.2 + (item.yPct % 7) * 0.4);
              const px = bx + nx * wave;
              const py = by + ny * wave;
              if (step === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.globalAlpha = 0.46 * (1 - z * 0.58);
            ctx.lineWidth = s === 0 ? 1.2 : 0.75;
            ctx.stroke();
          }
        } else {
          ctx.globalAlpha = item.warn ? 0.52 : 0.22;
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 6]);
          ctx.beginPath();
          ctx.moveTo(startX, startY);
          ctx.quadraticCurveTo(ctrlX, ctrlY, endX, endY);
          ctx.stroke();
        }

        // Moving pulse dot on connected or warning ties
        if (item.connected || item.warn) {
          const u = (t * 0.18 + (item.yPct % 17) * 0.05) % 1;
          const inv = 1 - u;
          const px = inv * inv * startX + 2 * inv * u * ctrlX + u * u * endX;
          const py = inv * inv * startY + 2 * inv * u * ctrlY + u * u * endY;
          ctx.setLineDash([]);
          ctx.globalAlpha = 0.92;
          ctx.fillStyle = item.warn ? warnColor : ink;
          ctx.beginPath();
          ctx.arc(px, py, 2.7, 0, Math.PI * 2);
          ctx.fill();
        }

        // Orbital ring anchor socket for linked machines
        if (item.side === "right") {
          ctx.setLineDash([]);
          ctx.globalAlpha = 0.82;
          ctx.fillStyle =
            styles.getPropertyValue("--lens-reach-ground").trim() ||
            styles.backgroundColor ||
            "Canvas";
          ctx.strokeStyle = ink;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          ctx.arc(startX, startY, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        ctx.restore();
      }
    },
    [items, doorEnabled],
  );

  return (
    <LineFigure
      draw={draw}
      className="nx-md-map-canvas"
      label="Map of this computer, connected devices, and linked machines"
    />
  );
}

function formatCodeWithGap(code: string): string {
  const clean = code.replace(/\s+/g, "");
  if (clean.length === 6) return `${clean.slice(0, 3)} ${clean.slice(3)}`;
  return code;
}

function WayInDetail({
  model,
  busyKey,
  actions,
}: {
  model: MachinesDevicesViewModel;
  busyKey: string | null;
  actions: MachinesDevicesHookActions;
}) {
  const [way, setWay] = useState<ReachWayKind>(model.wayIn.way);
  const [address, setAddress] = useState(model.wayIn.address);
  const [consent, setConsent] = useState(false);

  useEffect(() => {
    setWay(model.wayIn.way);
    setAddress(model.wayIn.address);
    setConsent(false);
  }, [model.wayIn.way, model.wayIn.address]);

  const spec = REACH_WAY_SPECS.find((s) => s.kind === way) ?? REACH_WAY_SPECS[0]!;
  const needsConsent = way === "egregore_relay";
  const dirty = way !== model.wayIn.way || address.trim() !== model.wayIn.address.trim();
  const canSave =
    dirty &&
    busyKey === null &&
    (!needsConsent || consent) &&
    (!spec.needsAddress || address.trim().length > 0);

  return (
    <div data-testid="reach-detail-door">
      <div className="nx-md-check-row">
        <div>
          <strong>Open the way in</strong>
          <small>
            {model.wayIn.enabled
              ? "Phones and browsers can reach this computer. Links between computers stay separate."
              : "Closed for phones and browsers. Links between computers stay unaffected."}
          </small>
        </div>
        <button
          type="button"
          role="switch"
          aria-label="Open the way in"
          aria-checked={model.wayIn.enabled}
          className="nx-md-sw"
          disabled={busyKey !== null}
          onClick={() => void actions.toggleWayIn(!model.wayIn.enabled)}
        />
      </div>

      <div className="nx-md-sheet-sec">
        <h3>How devices reach this computer</h3>
        {REACH_WAY_SPECS.map((option) => (
          <button
            key={option.kind}
            type="button"
            className="nx-md-way-option"
            aria-pressed={way === option.kind}
            onClick={() => {
              setWay(option.kind);
              if (option.kind !== "egregore_relay") setConsent(false);
            }}
          >
            <span className="nx-md-row-main">
              <span className="nx-md-row-name">{option.name}</span>
              <span className="nx-md-row-sub">{option.hint}</span>
            </span>
          </button>
        ))}

        {spec.needsAddress ? (
          <label className="nx-md-field">
            <span>Address</span>
            <input
              type="text"
              className="nx-md-input"
              placeholder={
                way === "self_hosted_relay"
                  ? "https://relay.example.com"
                  : "https://nexus.example.com"
              }
              value={address}
              onChange={(e) => setAddress(e.currentTarget.value)}
            />
          </label>
        ) : null}

        {needsConsent ? (
          <label className="nx-md-consent" data-testid="reach-relay-consent">
            <span className="nx-md-switch">
              <input
                type="checkbox"
                checked={consent}
                onChange={(e) => setConsent(e.currentTarget.checked)}
              />
              <span className="nx-md-sw-track" aria-hidden="true" />
            </span>
            <span>
              I agree that everything between my devices and this computer goes
              through the Egregore relay. It sees which device and which computer
              connect, when, and how much is sent.
            </span>
          </label>
        ) : null}

        <div className="nx-md-actions">
          <button
            type="button"
            className="nx-md-btn"
            data-tone="key"
            disabled={!canSave}
            onClick={() =>
              void actions.saveWayIn({
                way,
                address,
                enabled: model.wayIn.enabled,
                relayConsentAccepted: needsConsent ? consent : false,
              })
            }
          >
            {busyKey === "way:save" ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </div>
  );
}

function PendingRequestDetail({
  request,
  busyKey,
  actions,
}: {
  request: PendingDeviceRequestModel;
  busyKey: string | null;
  actions: MachinesDevicesHookActions;
}) {
  const [canSee, setCanSee] = useState(true);
  const [canMessage, setCanMessage] = useState(true);
  const [asOwner, setAsOwner] = useState(false);
  const [ownerName, setOwnerName] = useState("");

  const scopes = useMemo<DeviceScope[]>(() => {
    const out: DeviceScope[] = [];
    if (canSee) out.push("read");
    if (canMessage) out.push("message");
    return out;
  }, [canSee, canMessage]);

  return (
    <div data-testid="reach-detail-request">
      <p className="nx-md-sheet-sub">
        Check that this number matches the one shown on {request.label}.
      </p>
      <div className="nx-md-sheet-sec">
        <div className="nx-md-code-box">
          {formatCodeWithGap(request.confirmationCode)}
        </div>
      </div>

      <div className="nx-md-sheet-sec">
        <h3>What it may do</h3>
        <label className="nx-md-check-row">
          <span>
            See your agents
            <small>Read chats, status, and agent progress.</small>
          </span>
          <span className="nx-md-switch">
            <input
              type="checkbox"
              checked={canSee}
              disabled={asOwner}
              onChange={(e) => setCanSee(e.currentTarget.checked)}
            />
            <span className="nx-md-sw-track" aria-hidden="true" />
          </span>
        </label>
        <label className="nx-md-check-row">
          <span>
            Message your agents
            <small>Send instructions and answer waiting requests.</small>
          </span>
          <span className="nx-md-switch">
            <input
              type="checkbox"
              checked={canMessage}
              disabled={asOwner}
              onChange={(e) => setCanMessage(e.currentTarget.checked)}
            />
            <span className="nx-md-sw-track" aria-hidden="true" />
          </span>
        </label>
        <label className="nx-md-check-row">
          <span>
            This is my own phone
            <small>It counts as you, not only for what is chosen above.</small>
          </span>
          <span className="nx-md-switch">
            <input
              type="checkbox"
              checked={asOwner}
              onChange={(e) => setAsOwner(e.currentTarget.checked)}
            />
            <span className="nx-md-sw-track" aria-hidden="true" />
          </span>
        </label>
        {asOwner ? (
          <label className="nx-md-field">
            <span>Owner name</span>
            <input
              type="text"
              className="nx-md-input"
              placeholder="Your name"
              value={ownerName}
              onChange={(e) => setOwnerName(e.currentTarget.value)}
            />
          </label>
        ) : null}
      </div>

      <div className="nx-md-actions">
        <button
          type="button"
          className="nx-md-btn"
          data-tone="key"
          disabled={busyKey !== null || (!asOwner && scopes.length === 0)}
          onClick={() => {
            if (asOwner) {
              void actions.approveOwnerPhone(
                request.enrollmentId,
                request.confirmationCode,
                ownerName,
              );
            } else {
              void actions.approveRequest(
                request.enrollmentId,
                request.confirmationCode,
                scopes,
              );
            }
          }}
        >
          {busyKey?.startsWith("req:") ? "Working…" : "Let in"}
        </button>
        <button
          type="button"
          className="nx-md-btn"
          disabled={busyKey !== null}
          onClick={() => void actions.declineRequest(request.enrollmentId)}
        >
          Decline
        </button>
      </div>
    </div>
  );
}

function DeviceDetail({
  device,
  busyKey,
  actions,
}: {
  device: PairedDeviceRowModel;
  busyKey: string | null;
  actions: MachinesDevicesHookActions;
}) {
  const toggleScope = (scope: DeviceScope, checked: boolean) => {
    const next = new Set<DeviceScope>(device.raw.scopes);
    if (checked) next.add(scope);
    else next.delete(scope);
    void actions.updateDeviceScopes(device.id, [...next]);
  };

  return (
    <div data-testid="reach-detail-device">
      <p className="nx-md-sheet-sub">
        Paired {device.pairedLabel}. {device.summaryLine}.
      </p>
      <div className="nx-md-sheet-sec">
        <h3>What it may do</h3>
        <label className="nx-md-check-row">
          <span>
            See your agents
            <small>Read chats and status.</small>
          </span>
          <span className="nx-md-switch">
            <input
              type="checkbox"
              checked={device.canSee}
              disabled={busyKey !== null}
              onChange={(e) => toggleScope("read", e.currentTarget.checked)}
            />
            <span className="nx-md-sw-track" aria-hidden="true" />
          </span>
        </label>
        <label className="nx-md-check-row">
          <span>
            Message your agents
            <small>Send instructions and answer requests.</small>
          </span>
          <span className="nx-md-switch">
            <input
              type="checkbox"
              checked={device.canMessage}
              disabled={busyKey !== null}
              onChange={(e) => toggleScope("message", e.currentTarget.checked)}
            />
            <span className="nx-md-sw-track" aria-hidden="true" />
          </span>
        </label>
      </div>
      <div className="nx-md-actions">
        <button
          type="button"
          className="nx-md-btn"
          data-tone="danger"
          disabled={busyKey !== null}
          onClick={() => void actions.revokeDevice(device.id)}
        >
          {busyKey === `dev:rm:${device.id}` ? "Removing…" : "Remove device"}
        </button>
      </div>
    </div>
  );
}

function MachineDetail({
  machine,
  localAgents,
  availableChannels,
  ui,
  busyKey,
  actions,
}: {
  machine: LinkedMachineRowModel;
  localAgents: MachinesDevicesViewModel["thisComputer"]["agents"];
  availableChannels: readonly string[];
  ui: NexusUi;
  busyKey: string | null;
  actions: MachinesDevicesHookActions;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const [asking, setAsking] = useState(false);
  const stored = machine.raw.visibility;
  const { seen, choose } = useSeenChoice(stored ?? null, (words) => actions.setVisibility(machine.node, words));
  return (
    <div data-testid="reach-detail-machine">
      <p className="nx-md-sheet-sub">{machine.summaryLine}</p>
      {machine.trouble ? <p className="nx-md-sheet-sub" role="status">{machine.trouble}</p> : null}
      {machine.versionDiffers && machine.remoteNexusVersion ? (
        <p className="nx-md-sheet-sub">
          Runs Nexus {machine.remoteNexusVersion}.
        </p>
      ) : null}

      {machine.agents.length > 0 ? (
        <div className="nx-md-sheet-sec">
          <h3>Agents on {machine.node}</h3>
          {machine.agents.map((ag) => (
            <button
              key={ag.agentId}
              type="button"
              className="nx-md-row"
              onClick={() => actions.openRemoteChat(ag.member)}
            >
              <span className="nx-md-face">
                <Avatar m={ag.member} snapshot={snapshot} />
              </span>
              <span className="nx-md-row-main">
                <span className="nx-md-row-name">{ag.name}</span>
                <span className="nx-md-row-sub">{ag.subtitle}</span>
              </span>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          ))}
        </div>
      ) : null}

      {availableChannels.length > 0 ? (
        <div className="nx-md-sheet-sec">
          <h3>Shared channels</h3>
          {availableChannels.map((ch) => {
            const shared = machine.sharedThreads.includes(ch);
            return (
              <label key={ch} className="nx-md-check-row">
                <span>#{ch}</span>
                <span className="nx-md-switch">
                  <input
                    type="checkbox"
                    checked={shared}
                    disabled={busyKey !== null}
                    onChange={(e) =>
                      void actions.toggleSharedThread(
                        machine.node,
                        ch,
                        e.currentTarget.checked,
                      )
                    }
                  />
                  <span className="nx-md-sw-track" aria-hidden="true" />
                </span>
              </label>
            );
          })}
        </div>
      ) : null}

      {!machine.mine && seen ? (
        <>
          <WhoTheySee
            value={seen}
            agents={localAgents}
            onChange={choose}
          />
          {stored?.groups?.length ? (
            <p className="nx-md-sheet-sub">Also these groups: {stored.groups.join(", ")}. A choice here replaces them.</p>
          ) : null}
        </>
      ) : null}

      {asking ? (
        <p className="nx-md-sheet-sub" role="status">
          {machine.node} no longer sees or messages your agents, and you no longer reach its agents. For a new link you need a new invitation.
        </p>
      ) : null}
      <div className="nx-md-actions">
        <button
          type="button"
          className="nx-md-btn"
          data-tone="danger"
          disabled={busyKey !== null}
          onClick={() => (asking ? void actions.removeMachine(machine.node) : setAsking(true))}
        >
          {busyKey === `mac:rm:${machine.node}` ? "Removing…" : asking ? "Yes, remove the link" : "Remove link"}
        </button>
        {asking ? (
          <button type="button" className="nx-md-btn" onClick={() => setAsking(false)}>Keep it</button>
        ) : null}
      </div>
    </div>
  );
}

function AddSheetContent({
  ui,
  initialStep,
  busyKey,
  model,
  actions,
  onClose,
}: {
  ui: NexusUi;
  model: MachinesDevicesViewModel;
  initialStep: "phone" | "mine" | "talk" | "join" | null;
  busyKey: string | null;
  actions: MachinesDevicesHookActions;
  onClose: () => void;
}) {
  const [step, setStep] = useState<"choose" | "phone" | "mine" | "talk" | "join">(
    initialStep ?? "choose",
  );
  if (step === "choose") {
    return (
      <div data-testid="reach-add-choose">
        <PanelHead title="Add a machine or device">Connect a phone, browser, or another computer running Nexus.</PanelHead>
        <button
          type="button"
          className="nx-md-choice-card"
          onClick={() => setStep("phone")}
        >
          <span className="nx-md-ic">
            <Smartphone size={18} aria-hidden="true" />
          </span>
          <span className="nx-md-row-main">
            <span className="nx-md-row-name">Pair a phone or browser</span>
            <span className="nx-md-row-sub">
              Reach your agents from Lens on mobile or the web.
            </span>
          </span>
          <ChevronRight size={15} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="nx-md-choice-card"
          onClick={() => setStep("mine")}
        >
          <span className="nx-md-ic">
            <Server size={18} aria-hidden="true" />
          </span>
          <span className="nx-md-row-main">
            <span className="nx-md-row-name">Link another of your computers</span>
            <span className="nx-md-row-sub">
              Create a one-time invitation for another machine you run.
            </span>
          </span>
          <ChevronRight size={15} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="nx-md-choice-card"
          onClick={() => setStep("talk")}
        >
          <span className="nx-md-ic">
            <Upload size={18} aria-hidden="true" />
          </span>
          <span className="nx-md-row-main">
            <span className="nx-md-row-name">Invite someone else’s computer</span>
            <span className="nx-md-row-sub">
              You choose which of your agents they see.
            </span>
          </span>
          <ChevronRight size={15} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="nx-md-choice-card"
          onClick={() => setStep("join")}
        >
          <span className="nx-md-ic">
            <Network size={18} aria-hidden="true" />
          </span>
          <span className="nx-md-row-main">
            <span className="nx-md-row-name">Join with an invitation</span>
            <span className="nx-md-row-sub">
              Paste a code or connect with a direct token.
            </span>
          </span>
          <ChevronRight size={15} aria-hidden="true" />
        </button>
      </div>
    );
  }

  const back = () => setStep("choose");
  if (step === "phone") return <PairPhone ui={ui} model={model} busyKey={busyKey} actions={actions} onBack={back} onClose={onClose} />;
  if (step === "join") return <JoinComputer model={model} busyKey={busyKey} actions={actions} onClose={onClose} />;
  return <InviteComputer ui={ui} model={model} mine={step === "mine"} busyKey={busyKey} actions={actions} onBack={back} onClose={onClose} />;
}

function DetailPanel({
  selection,
  state,
  actions,
  ui,
  onCreatePasskey,
}: {
  onCreatePasskey(): void;
  selection: MachinesDevicesSelectionKey;
  state: MachinesDevicesHookState;
  actions: MachinesDevicesHookActions;
  ui: NexusUi;
}) {
  const { model, busyKey } = state;

  if (selection === "door") {
    return (
      <>
        <div className="nx-md-sheet-head">
          <div>
            <h2>The way in</h2>
            <p className="nx-md-sheet-sub">
              Phones and browsers · {model.wayIn.wayName}
            </p>
          </div>
        </div>
        <WayInDetail model={model} busyKey={busyKey} actions={actions} />
      </>
    );
  }

  if (selection === "me") {
    return (
      <div data-testid="reach-detail-me">
        <div className="nx-md-sheet-head">
          <div>
            <h2>{model.thisComputer.name}</h2>
            <p className="nx-md-sheet-sub">
              {model.thisComputer.localAgentCount}{" "}
              {model.thisComputer.localAgentCount === 1 ? "agent" : "agents"}
              {model.thisComputer.nexusVersion
                ? `, Nexus ${model.thisComputer.nexusVersion}`
                : ""}
            </p>
          </div>
        </div>
        <div className="nx-md-sheet-sec">
          <h3>Details</h3>
          <div className="nx-md-check-row">
            <span>Status</span>
            <span>{model.thisComputer.connected ? "Connected" : "Offline"}</span>
          </div>
          {model.thisComputer.reachableAddress ? (
            <div className="nx-md-check-row">
              <span>Reachable address</span>
              <span>{model.thisComputer.reachableAddress}</span>
            </div>
          ) : null}
          {model.thisComputer.signingFingerprint ? (
            <div className="nx-md-check-row">
              <span>Signing key</span>
              <span>{model.thisComputer.signingFingerprint.slice(0, 16)}</span>
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  if (selection === "you") {
    return (
      <div data-testid="reach-detail-you">
        <div className="nx-md-sheet-head">
          <div>
            <h2>You and your passkeys</h2>
            <p className="nx-md-sheet-sub">
              Passkeys let your paired devices sign in safely.
            </p>
          </div>
        </div>
        {model.passkeys.length > 0 ? (
          <div className="nx-md-sheet-sec">
            {model.passkeys.map((pk) => (
              <div key={pk.id} className="nx-md-check-row">
                <span>
                  {pk.label}
                  <small>{pk.detailLine}</small>
                </span>
                <button
                  type="button"
                  className="nx-md-btn"
                  data-size="sm"
                  data-tone="danger"
                  disabled={busyKey !== null}
                  onClick={() => void actions.revokePasskey(pk.id)}
                >
                  Remove
                </button>
              </div>
            ))}
            <div className="nx-md-actions">
              <button
                type="button"
                className="nx-md-btn"
                data-tone="danger"
                disabled={busyKey !== null}
                onClick={() => void actions.revokePasskey()}
              >
                Take back all passkeys
              </button>
            </div>
          </div>
        ) : (
          <p className="nx-md-empty-note">No passkeys enrolled yet.</p>
        )}
        <div className="nx-md-actions">
          <button type="button" className="nx-md-btn" onClick={onCreatePasskey}>
            <KeyRound size={16} aria-hidden="true" />
            Create a passkey
          </button>
        </div>
      </div>
    );
  }

  if (selection.startsWith("req:")) {
    const reqId = selection.slice("req:".length);
    const req = model.pendingRequests.find((r) => r.enrollmentId === reqId);
    if (!req) {
      return <p className="nx-md-empty-note">This request is no longer waiting.</p>;
    }
    return (
      <>
        <div className="nx-md-sheet-head">
          <div>
            <h2>{req.label} asks to connect</h2>
            <p className="nx-md-sheet-sub">Asked {req.whenLabel}</p>
          </div>
        </div>
        <PendingRequestDetail request={req} busyKey={busyKey} actions={actions} />
      </>
    );
  }

  if (selection.startsWith("dev:")) {
    const devId = selection.slice("dev:".length);
    const dev = model.devices.find((d) => d.id === devId);
    if (!dev) return <p className="nx-md-empty-note">Device no longer paired.</p>;
    return (
      <>
        <div className="nx-md-sheet-head">
          <div>
            <h2>{dev.label}</h2>
            <p className="nx-md-sheet-sub">
              {dev.online ? "Connected" : "Not connected"}
            </p>
          </div>
        </div>
        <DeviceDetail device={dev} busyKey={busyKey} actions={actions} />
      </>
    );
  }

  if (selection.startsWith("machine:")) {
    const node = selection.slice("machine:".length);
    const lower = node.toLowerCase();
    const machine = model.machines.find((m) => m.node.toLowerCase() === lower);
    if (!machine) {
      return (
        <p className="nx-md-empty-note">
          {state.loading ? "Loading machine…" : "Machine no longer linked."}
        </p>
      );
    }
    return (
      <>
        <div className="nx-md-sheet-head">
          <div>
            <h2>{machine.node}</h2>
            <p className="nx-md-sheet-sub">
              {machine.mine ? "Yours" : machine.ownerName ? `${machine.ownerName}’s` : "Peer"}
            </p>
          </div>
        </div>
        <MachineDetail
          key={machine.node}
          machine={machine}
          localAgents={model.thisComputer.agents}
          availableChannels={model.availableChannels}
          ui={ui}
          busyKey={busyKey}
          actions={actions}
        />
      </>
    );
  }

  if (selection.startsWith("invite:")) {
    const invId = selection.slice("invite:".length);
    const inv = model.invites.find((i) => i.inviteId === invId);
    if (!inv) return <p className="nx-md-empty-note">Invitation no longer active.</p>;
    return (
      <div data-testid="reach-detail-invite">
        <div className="nx-md-sheet-head">
          <div>
            <h2>Invitation for {inv.node}</h2>
            <p className="nx-md-sheet-sub">
              Works once, for another {inv.timeLeftLabel.replace(/\s+left$/, "")}.
            </p>
          </div>
        </div>
        <div className="nx-md-actions">
          <button
            type="button"
            className="nx-md-btn"
            data-tone="danger"
            disabled={busyKey !== null}
            onClick={() => void actions.revokeInvite(inv.inviteId)}
          >
            {busyKey === `inv:rm:${inv.inviteId}` ? "Cancelling…" : "Cancel invitation"}
          </button>
        </div>
      </div>
    );
  }

  return null;
}

const CREATE_PASSKEY = { kind: "signup" } as const;

export interface MachinesDevicesDecoProps {
  ui: NexusUi;
  initialNode?: string | null;
  acceptSettingsIntent?: boolean;
  /** Opens with setting up a passkey, and stands on the passkeys afterwards. */
  createPasskey?: boolean;
}

export function MachinesDevicesDeco({
  ui,
  initialNode,
  acceptSettingsIntent = true,
  createPasskey = false,
}: MachinesDevicesDecoProps) {
  const look = useSettingsLook();
  const sideSheet = useSideSheet();
  const snapshot = useNexusSnapshot(ui.store);
  const { state, actions } = useMachinesDevices(ui, {
    initialNode,
    acceptSettingsIntent,
  });
  const { model } = state;
  const [creatingPasskey, setCreatingPasskey] = useState(createPasskey);
  useEffect(() => { if (createPasskey) setCreatingPasskey(true); }, [createPasskey]);

  useEffect(() => {
    look?.onInner?.(true);
    return () => look?.onInner?.(false);
  }, [look]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (state.sheet.kind !== "none") {
        event.preventDefault();
        event.stopPropagation();
        actions.closeSheet();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [state.sheet.kind, actions]);

  // Compute map positions for pending requests + filtered devices (left) and filtered machines (right)
  const mapEntries = useMemo(() => {
    const leftItems: Array<{
      key: MachinesDevicesSelectionKey;
      name: string;
      sub: string;
      warn: boolean;
      connected: boolean;
      kind: DeviceKind;
    }> = [
      ...model.pendingRequests.map((req) => ({
        key: `req:${req.enrollmentId}` as MachinesDevicesSelectionKey,
        name: req.label,
        sub: "asks to connect",
        warn: true,
        connected: false,
        kind: req.deviceKind,
      })),
      ...model.filteredDevices.slice(0, 5).map((dev) => ({
        key: `dev:${dev.id}` as MachinesDevicesSelectionKey,
        name: dev.label,
        sub: dev.online ? "connected" : dev.seenLabel,
        warn: false,
        connected: dev.online,
        kind: dev.deviceKind,
      })),
    ];

    const rightItems = model.filteredMachines.slice(0, 5).map((m) => ({
      key: `machine:${m.node}` as MachinesDevicesSelectionKey,
      name: m.node,
      sub:
        m.queuedDmCount > 0
          ? `${m.queuedDmCount} ${m.queuedDmCount === 1 ? "message waits" : "messages wait"}`
          : m.mine
            ? "yours"
            : m.ownerName
              ? `${m.ownerName}’s`
              : m.connected
                ? "connected"
                : (m.sinceLabel ?? "can't be reached"),
      warn: m.queuedDmCount > 0,
      connected: m.connected,
      machine: m,
    }));

    const placeY = (idx: number, total: number): number => {
      if (total <= 1) return 50;
      const top = 16;
      const bottom = 84;
      return top + ((bottom - top) * idx) / (total - 1);
    };

    const positioned: PositionedItem[] = [
      ...leftItems.map((it, idx) => ({
        key: it.key,
        xPct: idx === 0 || idx === leftItems.length - 1 ? 12 : 9,
        yPct: placeY(idx, leftItems.length),
        connected: it.connected,
        warn: it.warn,
        side: "left" as const,
      })),
      ...rightItems.map((it, idx) => ({
        key: it.key,
        xPct: idx === 1 ? 88 : 83,
        yPct: placeY(idx, rightItems.length),
        connected: it.connected,
        warn: it.warn,
        side: "right" as const,
      })),
    ];

    return { leftItems, rightItems, positioned };
  }, [model.pendingRequests, model.filteredDevices, model.filteredMachines]);

  const firstPending = model.pendingRequests[0] ?? null;
  const passkeyDone = () => {
    setCreatingPasskey(false);
    actions.openItem("you");
  };

  if (creatingPasskey) {
    return (
      <DevicesRemoteAccessView
        ui={ui}
        embedded
        initialPage={CREATE_PASSKEY}
        onBack={passkeyDone}
        onPasskeyDone={passkeyDone}
      />
    );
  }
  return (
    <div className="nx-md-shell" data-testid="machines-devices-deco">
      <PageMotion page={state.view} />
      <header className="nx-md-head">
        <div className="nx-md-head-title">
          <h1>Machines and Devices</h1>
          <p className="nx-md-status" data-testid="reach-status-summary">
            {model.statusSummary}
            {firstPending ? (
              <>
                {", "}
                <button
                  type="button"
                  className="nx-md-warn-link"
                  onClick={() => actions.openItem(`req:${firstPending.enrollmentId}`)}
                >
                  {model.pendingRequests.length}{" "}
                  {model.pendingRequests.length === 1
                    ? "asks to connect"
                    : "ask to connect"}
                </button>
              </>
            ) : null}
          </p>
        </div>

        <div className="nx-md-controls">
          <div className="nx-md-vw" role="group" aria-label="View">
            <button
              type="button"
              aria-pressed={state.view === "map"}
              onClick={() => actions.setView("map")}
            >
              <Waypoints size={15} aria-hidden="true" />
              Map
            </button>
            <button
              type="button"
              aria-pressed={state.view === "cards"}
              onClick={() => actions.setView("cards")}
            >
              <LayoutGrid size={15} aria-hidden="true" />
              Cards
            </button>
            <button
              type="button"
              aria-pressed={state.view === "list"}
              onClick={() => actions.setView("list")}
            >
              <List size={15} aria-hidden="true" />
              List
            </button>
          </div>

          <label className="nx-md-find">
            <Search size={15} aria-hidden="true" />
            <input
              type="text"
              placeholder="Find"
              aria-label="Find a machine or device"
              value={state.search}
              onChange={(e) => actions.setSearch(e.currentTarget.value)}
            />
          </label>

          <button
            type="button"
            className="nx-md-btn"
            data-tone="key"
            onClick={() => actions.openAdd(null)}
          >
            <Plus size={16} aria-hidden="true" />
            Add
          </button>
        </div>
      </header>

      {state.notice ? (
        <div
          className="nx-md-notice"
          data-tone={state.notice.tone}
          role={state.notice.tone === "error" ? "alert" : "status"}
          data-testid="reach-notice"
        >
          <span className="nx-md-notice-text">{state.notice.text}</span>
          {state.notice.removeDeviceId ? (
            <button
              type="button"
              className="nx-md-btn"
              data-size="sm"
              data-tone="danger"
              disabled={state.busyKey !== null}
              onClick={() => void actions.revokeDevice(state.notice!.removeDeviceId!)}
            >
              Remove this device now
            </button>
          ) : null}
          {state.notice.openDevicesList ? (
            <button
              type="button"
              className="nx-md-btn"
              data-size="sm"
              onClick={() => actions.setView("cards")}
            >
              Open Devices
            </button>
          ) : null}
        </div>
      ) : state.error ? (
        isLocalGatewayUnavailableError(state.error) ? (
          <div
            className="nx-md-notice"
            role="status"
            data-testid="reach-gateway-needed"
          >
            <span className="nx-md-notice-text">{LOCAL_GATEWAY_NEEDED_MESSAGE}</span>
          </div>
        ) : (
          <div
            className="nx-md-notice"
            data-tone="error"
            role="alert"
            data-testid="reach-load-error"
          >
            <span className="nx-md-notice-text">
              {sanitizeReachError(state.error, "Could not load devices and linked computers.")}
            </span>
          </div>
        )
      ) : null}

      {state.loading && model.devices.length === 0 && model.machines.length === 0 ? (
        <div className="nx-md-body" aria-busy="true" data-testid="reach-loading">
          <div className="nx-md-skel" />
          <div className="nx-md-skel" />
          <div className="nx-md-skel" />
        </div>
      ) : state.view === "map" ? (
        <div key="map" className="nx-md-body" data-testid="reach-map-view">
          <div className="nx-md-map">
            <MapFigure
              items={mapEntries.positioned}
              doorEnabled={model.wayIn.enabled}
            />
            <div className="nx-md-map-spots">
              <button
                type="button"
                className="nx-md-hub"
                onClick={() => actions.openItem("me")}
              >
                <strong>{model.thisComputer.name}</strong>
                <span>
                  {model.thisComputer.localAgentCount}{" "}
                  {model.thisComputer.localAgentCount === 1 ? "agent" : "agents"}
                </span>
              </button>

              <div className="nx-md-door">
                <button
                  type="button"
                  className="nx-md-door-btn"
                  onClick={() => actions.openItem("door")}
                >
                  <span className="nx-md-door-mark">
                    <Network size={18} aria-hidden="true" />
                  </span>
                  <span className="nx-md-door-label">Phones &amp; browsers</span>
                  <span className="nx-md-door-sub">{model.wayIn.wayName}</span>
                </button>
                <button
                  type="button"
                  role="switch"
                  aria-label="Toggle the way in"
                  aria-checked={model.wayIn.enabled}
                  className="nx-md-sw"
                  disabled={state.busyKey !== null}
                  onClick={() => void actions.toggleWayIn(!model.wayIn.enabled)}
                />
              </div>

              {mapEntries.leftItems.map((item, idx) => {
                const pos = mapEntries.positioned[idx]!;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className="nx-md-node"
                    data-pending={item.key.startsWith("req:") ? "true" : undefined}
                    data-dim={!item.connected && !item.warn ? "true" : undefined}
                    style={{ left: `${pos.xPct}%`, top: `${pos.yPct}%` }}
                    onClick={() => actions.openItem(item.key)}
                  >
                    <span className="nx-md-ic">
                      <DeviceIcon kind={item.kind} />
                    </span>
                    <span className="nx-md-node-name">{item.name}</span>
                    <span
                      className="nx-md-node-sub"
                      data-tone={item.warn ? "warn" : undefined}
                    >
                      {item.sub}
                    </span>
                  </button>
                );
              })}

              {mapEntries.rightItems.map((item, idx) => {
                const pos = mapEntries.positioned[mapEntries.leftItems.length + idx]!;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className="nx-md-node"
                    data-pending={item.key.startsWith("req:") ? "true" : undefined}
                    data-dim={!item.connected && !item.warn ? "true" : undefined}
                    style={{ left: `${pos.xPct}%`, top: `${pos.yPct}%` }}
                    onClick={() => actions.openItem(item.key)}
                  >
                    <span className="nx-md-ic">
                      <Server size={18} aria-hidden="true" />
                    </span>
                    <span className="nx-md-node-name">{item.name}</span>
                    <span
                      className="nx-md-node-sub"
                      data-tone={item.warn ? "warn" : undefined}
                    >
                      {item.sub}
                    </span>
                    {item.machine.agents.length > 0 ? (
                      <span className="nx-md-faces">
                        {item.machine.agents.slice(0, 3).map((ag) => (
                          <span key={ag.agentId} className="nx-md-face">
                            <Avatar m={ag.member} snapshot={snapshot} />
                          </span>
                        ))}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : state.view === "cards" ? (
        <div key="cards" className="nx-md-body" data-testid="reach-cards-view">
          <div className="nx-md-cards">
            <div className="nx-md-cards-top">
              <section className="nx-md-hero" data-testid="reach-hero-card">
                <HeroWave />
                {model.hero.kind === "request" ? (
                  <>
                    <div className="nx-md-hero-body">
                      <span className="nx-md-hero-eyebrow">
                        Asked {model.hero.request.whenLabel}
                      </span>
                      <h2>{model.hero.request.label} asks to connect</h2>
                      <p>
                        Its number is{" "}
                        <strong>
                          {formatCodeWithGap(model.hero.request.confirmationCode)}
                        </strong>
                      </p>
                    </div>
                    <div className="nx-md-hero-actions">
                      <button
                        type="button"
                        className="nx-md-btn"
                        data-tone="key"
                        onClick={() =>
                          actions.openItem(`req:${model.hero.kind === "request" ? model.hero.request.enrollmentId : ""}`)
                        }
                      >
                        Compare
                      </button>
                      <button
                        type="button"
                        className="nx-md-btn"
                        disabled={state.busyKey !== null}
                        onClick={() => {
                          if (model.hero.kind === "request") {
                            void actions.declineRequest(model.hero.request.enrollmentId);
                          }
                        }}
                      >
                        Decline
                      </button>
                    </div>
                  </>
                ) : model.hero.kind === "queued" ? (
                  <>
                    <div className="nx-md-hero-body">
                      <span className="nx-md-hero-eyebrow">Waiting to reach</span>
                      <h2>
                        {model.hero.machine.node} has {model.hero.machine.queuedDmCount}{" "}
                        waiting{" "}
                        {model.hero.machine.queuedDmCount === 1 ? "message" : "messages"}
                      </h2>
                      <p>{model.hero.machine.summaryLine}</p>
                    </div>
                    <div className="nx-md-hero-actions">
                      <button
                        type="button"
                        className="nx-md-btn"
                        data-tone="key"
                        onClick={() => {
                          if (model.hero.kind === "queued") {
                            actions.openItem(`machine:${model.hero.machine.node}`);
                          }
                        }}
                      >
                        Open
                      </button>
                    </div>
                  </>
                ) : model.hero.kind === "connected" ? (
                  <div className="nx-md-hero-body">
                    <span className="nx-md-hero-eyebrow">Connected</span>
                    <h2>
                      {model.hero.count}{" "}
                      {model.hero.count === 1 ? "place connected" : "places connected"}
                    </h2>
                    <p>{model.hero.summary}</p>
                  </div>
                ) : (
                  <div className="nx-md-hero-body">
                    <span className="nx-md-hero-eyebrow">Local only</span>
                    <h2>Only this computer right now</h2>
                    <p>Pair a phone or link another computer when you are ready.</p>
                  </div>
                )}
              </section>

              <section className="nx-md-tile">
                <div className="nx-md-tile-head">
                  <Network size={16} aria-hidden="true" />
                  <h2>The way in</h2>
                  <button
                    type="button"
                    role="switch"
                    aria-label="Toggle the way in"
                    aria-checked={model.wayIn.enabled}
                    className="nx-md-sw"
                    disabled={state.busyKey !== null}
                    onClick={() => void actions.toggleWayIn(!model.wayIn.enabled)}
                  />
                </div>
                <button
                  type="button"
                  className="nx-md-way-btn"
                  onClick={() => actions.openItem("door")}
                >
                  <span className="nx-md-way-title">
                    <Network size={18} aria-hidden="true" />
                    {model.wayIn.wayName}
                  </span>
                  <span className="nx-md-way-hint">
                    Phones and browsers · {model.wayIn.wayHint}
                  </span>
                </button>
              </section>
            </div>

            <div className="nx-md-col">
              <section className="nx-md-tile">
                <div className="nx-md-tile-head">
                  <Smartphone size={16} aria-hidden="true" />
                  <h2>Devices</h2>
                  <button
                    type="button"
                    className="nx-md-btn"
                    data-tone="quiet"
                    data-icon-only="true"
                    aria-label="Pair a device"
                    onClick={() => actions.openAdd("phone")}
                  >
                    <Plus size={16} aria-hidden="true" />
                  </button>
                </div>

                {model.filteredDevices.length > 0 ? (
                  model.filteredDevices.map((dev) => (
                    <button
                      key={dev.id}
                      type="button"
                      className="nx-md-row"
                      onClick={() => actions.openItem(`dev:${dev.id}`)}
                    >
                      <span className="nx-md-ic">
                        <DeviceIcon kind={dev.deviceKind} />
                      </span>
                      <span className="nx-md-row-main">
                        <span className="nx-md-row-name">{dev.label}</span>
                        <span className="nx-md-row-sub">{dev.summaryLine}</span>
                      </span>
                      <span
                        className="nx-md-dot"
                        data-state={dev.online ? "on" : undefined}
                        aria-hidden="true"
                      />
                    </button>
                  ))
                ) : (
                  <p className="nx-md-empty-note">No paired devices yet.</p>
                )}

                {model.removedDevices.length > 0 ? (
                  <button
                    type="button"
                    className="nx-md-muted-link"
                    onClick={actions.openRemoved}
                  >
                    {model.removedDevices.length} removed
                  </button>
                ) : null}
              </section>

              <section className="nx-md-tile">
                <div className="nx-md-tile-head">
                  <KeyRound size={16} aria-hidden="true" />
                  <h2>You</h2>
                </div>
                <button
                  type="button"
                  className="nx-md-row"
                  onClick={() => actions.openItem("you")}
                >
                  <span className="nx-md-ic">
                    <ShieldCheck size={18} aria-hidden="true" />
                  </span>
                  <span className="nx-md-row-main">
                    <span className="nx-md-row-name">
                      {model.passkeys.length}{" "}
                      {model.passkeys.length === 1 ? "passkey" : "passkeys"}
                    </span>
                    <span className="nx-md-row-sub">
                      They let your devices in
                    </span>
                  </span>
                </button>
              </section>
            </div>

            <div className="nx-md-col">
              <section className="nx-md-tile">
                <div className="nx-md-tile-head">
                  <Server size={16} aria-hidden="true" />
                  <h2>Machines</h2>
                  <button
                    type="button"
                    className="nx-md-btn"
                    data-tone="quiet"
                    data-icon-only="true"
                    aria-label="Link a machine"
                    onClick={() => actions.openAdd("mine")}
                  >
                    <Plus size={16} aria-hidden="true" />
                  </button>
                </div>

                <button
                  type="button"
                  className="nx-md-row"
                  onClick={() => actions.openItem("me")}
                >
                  <span className="nx-md-ic">
                    <Monitor size={18} aria-hidden="true" />
                  </span>
                  <span className="nx-md-row-main">
                    <span className="nx-md-row-name">{model.thisComputer.name}</span>
                    <span className="nx-md-row-sub">
                      {model.thisComputer.localAgentCount}{" "}
                      {model.thisComputer.localAgentCount === 1 ? "agent" : "agents"}
                      {model.thisComputer.nexusVersion
                        ? `, Nexus ${model.thisComputer.nexusVersion}`
                        : ""}
                    </span>
                  </span>
                  <span
                    className="nx-md-dot"
                    data-state={model.thisComputer.connected ? "on" : undefined}
                    aria-hidden="true"
                  />
                </button>

                {model.filteredMachines.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    className="nx-md-row"
                    onClick={() => actions.openItem(`machine:${m.node}`)}
                  >
                    <span className="nx-md-ic">
                      <Server size={18} aria-hidden="true" />
                    </span>
                    <span className="nx-md-row-main">
                      <span className="nx-md-row-name">{m.node}</span>
                      <span
                        className="nx-md-row-sub"
                        data-tone={!m.connected && m.queuedDmCount > 0 ? "warn" : undefined}
                      >
                        {m.summaryLine}
                      </span>
                    </span>
                    {m.agents.length > 0 ? (
                      <span className="nx-md-faces">
                        {m.agents.slice(0, 3).map((ag) => (
                          <span key={ag.agentId} className="nx-md-face">
                            <Avatar m={ag.member} snapshot={snapshot} />
                          </span>
                        ))}
                      </span>
                    ) : null}
                    <span
                      className="nx-md-dot"
                      data-state={m.connected ? "on" : undefined}
                      aria-hidden="true"
                    />
                  </button>
                ))}

                {model.invites.map((inv) => (
                  <button
                    key={inv.id}
                    type="button"
                    className="nx-md-row"
                    onClick={() => actions.openItem(`invite:${inv.inviteId}`)}
                  >
                    <span className="nx-md-ic">
                      <Upload size={18} aria-hidden="true" />
                    </span>
                    <span className="nx-md-row-main">
                      <span className="nx-md-row-name">Invitation for {inv.node}</span>
                      <span className="nx-md-row-sub">
                        Works once, for another {inv.timeLeftLabel.replace(/\s+left$/, "")}
                      </span>
                    </span>
                  </button>
                ))}
              </section>
            </div>
          </div>
        </div>
      ) : (
        <div key="list" className="nx-md-body" data-testid="reach-list-view">
          <div className="nx-md-split">
            <div className="nx-md-list-col">
              {model.pendingRequests.length > 0 ? (
                <>
                  <p className="nx-md-group-head">Waiting for you</p>
                  {model.pendingRequests.map((req) => (
                    <button
                      key={req.enrollmentId}
                      type="button"
                      className="nx-md-row"
                      aria-current={
                        state.selectedKey === `req:${req.enrollmentId}` ? "true" : undefined
                      }
                      onClick={() => actions.openItem(`req:${req.enrollmentId}`)}
                    >
                      <span className="nx-md-ic">
                        <DeviceIcon kind={req.deviceKind} />
                      </span>
                      <span className="nx-md-row-main">
                        <span className="nx-md-row-name">{req.label}</span>
                        <span className="nx-md-row-sub" data-tone="warn">
                          Asks to connect · {formatCodeWithGap(req.confirmationCode)}
                        </span>
                      </span>
                      <span className="nx-md-dot" data-state="warn" aria-hidden="true" />
                    </button>
                  ))}
                </>
              ) : null}

              <p className="nx-md-group-head">The way in</p>
              <button
                type="button"
                className="nx-md-row"
                aria-current={state.selectedKey === "door" ? "true" : undefined}
                onClick={() => actions.openItem("door")}
              >
                <span className="nx-md-ic">
                  <Network size={18} aria-hidden="true" />
                </span>
                <span className="nx-md-row-main">
                  <span className="nx-md-row-name">{model.wayIn.wayName}</span>
                  <span className="nx-md-row-sub">
                    {model.wayIn.enabled ? "Open" : "Closed"}
                  </span>
                </span>
                <span
                  className="nx-md-dot"
                  data-state={model.wayIn.enabled ? "on" : undefined}
                  aria-hidden="true"
                />
              </button>

              <p className="nx-md-group-head">Devices</p>
              {model.filteredDevices.map((dev) => (
                <button
                  key={dev.id}
                  type="button"
                  className="nx-md-row"
                  aria-current={state.selectedKey === `dev:${dev.id}` ? "true" : undefined}
                  onClick={() => actions.openItem(`dev:${dev.id}`)}
                >
                  <span className="nx-md-ic">
                    <DeviceIcon kind={dev.deviceKind} />
                  </span>
                  <span className="nx-md-row-main">
                    <span className="nx-md-row-name">{dev.label}</span>
                    <span className="nx-md-row-sub">{dev.summaryLine}</span>
                  </span>
                  <span
                    className="nx-md-dot"
                    data-state={dev.online ? "on" : undefined}
                    aria-hidden="true"
                  />
                </button>
              ))}

              <p className="nx-md-group-head">Machines</p>
              <button
                type="button"
                className="nx-md-row"
                aria-current={state.selectedKey === "me" ? "true" : undefined}
                onClick={() => actions.openItem("me")}
              >
                <span className="nx-md-ic">
                  <Monitor size={18} aria-hidden="true" />
                </span>
                <span className="nx-md-row-main">
                  <span className="nx-md-row-name">{model.thisComputer.name}</span>
                  <span className="nx-md-row-sub">
                    {model.thisComputer.localAgentCount}{" "}
                    {model.thisComputer.localAgentCount === 1 ? "agent" : "agents"}
                  </span>
                </span>
                <span
                  className="nx-md-dot"
                  data-state={model.thisComputer.connected ? "on" : undefined}
                  aria-hidden="true"
                />
              </button>
              {model.filteredMachines.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className="nx-md-row"
                  aria-current={
                    state.selectedKey === `machine:${m.node}` ? "true" : undefined
                  }
                  onClick={() => actions.openItem(`machine:${m.node}`)}
                >
                  <span className="nx-md-ic">
                    <Server size={18} aria-hidden="true" />
                  </span>
                  <span className="nx-md-row-main">
                    <span className="nx-md-row-name">{m.node}</span>
                    <span className="nx-md-row-sub">{m.summaryLine}</span>
                  </span>
                  {m.agents.length > 0 ? (
                    <span className="nx-md-faces">
                      {m.agents.slice(0, 3).map((ag) => (
                        <span key={ag.agentId} className="nx-md-face">
                          <Avatar m={ag.member} snapshot={snapshot} />
                        </span>
                      ))}
                    </span>
                  ) : null}
                  <span
                    className="nx-md-dot"
                    data-state={m.connected ? "on" : undefined}
                    aria-hidden="true"
                  />
                </button>
              ))}

              <p className="nx-md-group-head">You</p>
              <button
                type="button"
                className="nx-md-row"
                aria-current={state.selectedKey === "you" ? "true" : undefined}
                onClick={() => actions.openItem("you")}
              >
                <span className="nx-md-ic">
                  <ShieldCheck size={18} aria-hidden="true" />
                </span>
                <span className="nx-md-row-main">
                  <span className="nx-md-row-name">
                    {model.passkeys.length}{" "}
                    {model.passkeys.length === 1 ? "passkey" : "passkeys"}
                  </span>
                  <span className="nx-md-row-sub">They let your devices in</span>
                </span>
              </button>
            </div>

            <div className="nx-md-detail-col" data-testid="reach-list-detail">
              <DetailPanel
                selection={state.selectedKey}
                state={state}
                actions={actions}
                ui={ui}
                onCreatePasskey={() => setCreatingPasskey(true)}
              />
            </div>
          </div>
        </div>
      )}

      {state.sheet.kind !== "none" ? (
        <div
          className="nx-md-sheet-backdrop"
          data-testid="reach-sheet-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) actions.closeSheet();
          }}
        >
          <aside ref={sideSheet} className="nx-md-sheet" data-testid="reach-sheet" aria-label="Details">
            <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 4 }}>
              <button
                type="button"
                className="nx-md-btn"
                data-tone="quiet"
                data-icon-only="true"
                aria-label="Close"
                onClick={actions.closeSheet}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>

            {state.sheet.kind === "detail" ? (
              <DetailPanel
                selection={state.sheet.key}
                state={state}
                actions={actions}
                ui={ui}
                onCreatePasskey={() => setCreatingPasskey(true)}
              />
            ) : state.sheet.kind === "open_way" ? (
              <OpenTheWay
                ui={ui}
                wayIn={model.wayIn}
                consentRequired={Boolean(state.sheet.consentRequired)}
                onOpened={actions.completeOpenWay}
                onCancel={actions.closeSheet}
                onOtherWay={() => actions.openItem("door")}
              />
            ) : state.sheet.kind === "add" ? (
              <AddSheetContent
                ui={ui}
                initialStep={state.sheet.step ?? null}
                busyKey={state.busyKey}
                model={state.model}
                actions={actions}
                onClose={actions.closeSheet}
              />
            ) : (
              <div data-testid="reach-removed-sheet">
                <div className="nx-md-sheet-head">
                  <div>
                    <h2>Removed devices</h2>
                    <p className="nx-md-sheet-sub">
                      These devices can no longer connect to this computer.
                    </p>
                  </div>
                </div>
                {model.removedDevices.map((d) => (
                  <div key={d.id} className="nx-md-check-row">
                    <span>
                      {d.label}
                      <small>Removed {d.removedLabel}</small>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </aside>
        </div>
      ) : null}
    </div>
  );
}
