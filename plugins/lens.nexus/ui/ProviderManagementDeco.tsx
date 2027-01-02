/**
 * Settings > Provider Management — Obsidian Deco surface.
 *
 * Purely presentational component wired to `useProviderManagement`.
 * Subscribes only through shared stores; delegates sign-in to the existing
 * `AccountSignInDialog` and account removal to `RemoveAccount`.
 */

import { timeOfDay } from "@/ui/design/utils/dayClock";
import { BarFill } from "@/ui/design/motion/Rolls";
import { PageMotion } from "@/ui/design/motion/PageMotion";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { DetailSheet } from "./DetailSheet";
import { PhoneProviders } from "./PhoneNexusSettings";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ArrowUp,
  ChevronRight,
  LayoutGrid,
  List,
  Minus,
  MoreHorizontal,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { LineFigure, type LineSheet } from "@/ui/design/primitives/display/LineFigure";
import { useSettingsLook } from "@/ui/design/patterns/settingRows";
import {
  displayProxyUrl,
  parseProxyUrl,
  sameHarness,
  signInHostFromUi,
} from "./accountSignIn";
import { isHumanMember, isRemoteMember, visibleMembers } from "./model";
import { getAgentAccountStore } from "./agentAccountStore";
import { AgentForAccount } from "./AgentForAccount";
import { AccountSignInDialog, type SignInTarget } from "./components/AccountSignIn";
import { HarnessMark } from "./components/HarnessMark";
import { Avatar } from "./components/NexusDirectory";
import { RemoveAccount } from "./components/RemoveAccount";
import { useNexusSnapshot } from "./hooks";
import { canReadProxyActivity } from "./proxyActivityStore";
import {
  ACCOUNTS_CHANGED,
  createNexusManagerClient,
} from "./nexusManagerApi";
import {
  showKeptAccountFolderCommand,
} from "./providerManagementCommands";
import type {
  ProviderAccountRowModel,
  ProviderGroupModel,
} from "./providerManagementModel";
import type { NexusUi } from "./runtime";
import {
  useProviderManagement,
  type ProviderManagementHookActions,
} from "./useProviderManagement";
import "./providerManagementDeco.css";

const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function nextSevenDayLabels(): readonly string[] {
  const today = new Date().getDay();
  return Array.from({ length: 7 }, (_, i) =>
    i === 0 ? "Now" : SHORT_DAYS[(today + i) % 7]!,
  );
}

function hashSeed(id: string): number {
  let h = 1;
  for (let i = 0; i < id.length; i += 1) {
    h = (h * 31 + id.charCodeAt(i)) % 997;
  }
  return h;
}

function observedLabel(iso: string | null, stale: boolean): string {
  if (!iso) return stale ? "Last known reading" : "Allowance reading";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return stale ? "Last known reading" : "Checked recently";
  const mins = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  if (stale) {
    const d = new Date(ts);
    return `Last known, ${timeOfDay(d)}`;
  }
  if (mins < 1) return "Checked just now";
  if (mins < 60) return `Checked ${mins} ${mins === 1 ? "minute" : "minutes"} ago`;
  const hrs = Math.round(mins / 60);
  return `Checked ${hrs} ${hrs === 1 ? "hour" : "hours"} ago`;
}

/**
 * Quiet week-ahead allowance wave rendered via the shared `LineFigure` loop.
 * Uses only the canvas element's computed CSS token colors (zero literal colors).
 */
function AllowanceWave({
  account,
  big,
}: {
  account: ProviderAccountRowModel;
  big?: boolean;
}) {
  const seed = useMemo(() => hashSeed(account.id), [account.id]);
  const pctLeft = account.weeklyPercentLeft ?? account.lowestPercentLeft ?? 0;
  const resetHours = Math.max(
    4,
    Math.min(164, account.weeklyResetHours ?? 72),
  );
  const resetLabel = useMemo(() => {
    const win =
      account.windows.find((w) => w.weekly) ?? account.windows[0] ?? null;
    if (!win?.resetPhrase) return "";
    return win.resetPhrase.replace(/^full again\s+/i, "full ");
  }, [account.windows]);

  const draw = useCallback(
    (sheet: LineSheet) => {
      const { ctx, width: w, height: h, time: t, ink, canvas } = sheet;
      if (w <= 4 || h <= 4) return;
      const styles = getComputedStyle(canvas);
      const baseInk = big
        ? styles.getPropertyValue("--lens-providers-hero-ink").trim() || ink
        : styles.getPropertyValue("--lens-providers-wave").trim() || ink;
      const accentInk = big ? baseInk : ink;

      const top = big ? 26 : 20;
      const mid = (top + h - 1) / 2;
      const amp = Math.max(4, (h - 1 - top) / 2);
      const rx = (resetHours / 168) * w;

      const leftAt = (x: number): number => {
        const hrs = (x / w) * 168;
        if (hrs < resetHours) {
          const frac = Math.max(0, 1 - (hrs / resetHours) * 0.45);
          return (pctLeft / 100) * frac;
        }
        const after = (hrs - resetHours) / Math.max(1, 168 - resetHours);
        return Math.max(0.25, 1 - after * 0.35);
      };

      const beat = (x: number): number =>
        0.3 +
        0.7 *
          Math.pow(
            Math.abs(
              Math.sin(x * 0.021 + seed * 1.7) * Math.cos(x * 0.0083 + seed) +
                0.25 * Math.sin(x * 0.047),
            ),
            0.8,
          );

      // Quiet baseline
      ctx.save();
      ctx.globalAlpha = big ? 0.16 : 0.1;
      ctx.fillStyle = baseInk;
      ctx.fillRect(0, mid - 0.5, w, 1);
      ctx.restore();

      // Multi-strand quiet sound wave before and after reset
      const layers = big ? 9 : 6;
      const segments: Array<readonly [number, number, string, number]> = [
        [0, rx, accentInk, big ? 0.8 : 0.62],
        [rx, w, baseInk, big ? 0.34 : 0.18],
      ];

      for (const [x0, x1, color, opacity] of segments) {
        if (x1 <= x0 + 1) continue;
        for (let l = 0; l < layers; l += 1) {
          const z = l / Math.max(1, layers - 1);
          ctx.beginPath();
          for (let x = x0; ; x = Math.min(x1, x + 2)) {
            const sampleX = x === x1 && x1 === rx ? Math.max(x0, x - 0.8) : x;
            const vol = Math.min(1, beat(sampleX)) * leftAt(sampleX) * amp;
            const y =
              mid +
              vol *
                (1 - z * 0.82) *
                Math.sin(
                  sampleX * (big ? 0.1 : 0.135) + z * 1.5 + t * 0.22,
                );
            if (x === x0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
            if (x >= x1) break;
          }
          ctx.save();
          ctx.strokeStyle = color;
          ctx.globalAlpha = Math.max(0.05, opacity * (1 - z * 0.72));
          ctx.lineWidth = l === 0 ? 1 : 0.75;
          ctx.stroke();
          ctx.restore();
        }
      }

      // Reset marker & label
      ctx.save();
      ctx.fillStyle = baseInk;
      ctx.globalAlpha = big ? 0.65 : 0.45;
      ctx.fillRect(rx - 0.5, top, 1, h - top);
      if (resetLabel) {
        const fs = big ? 13 : 12;
        ctx.font = `500 ${fs}px ${styles.fontFamily || "sans-serif"}`;
        const lw = ctx.measureText(resetLabel).width;
        const lx = Math.max(0, Math.min(rx, w - lw));
        ctx.globalAlpha = big ? 0.92 : 0.7;
        ctx.fillText(resetLabel, lx, top - 6);
      }
      ctx.restore();
    },
    [big, pctLeft, resetHours, resetLabel, seed],
  );

  return (
    <LineFigure
      draw={draw}
      className={big ? "nx-pm-hero-wave" : "nx-pm-rbn"}
      label={`${account.label} week ahead: ${pctLeft}% left`}
    />
  );
}

function AgentFaceCluster({
  account,
  snapshot,
}: {
  account: ProviderAccountRowModel;
  snapshot: ReturnType<typeof useNexusSnapshot>;
}) {
  if (account.agents.length === 0) return null;
  const shown = account.agents.slice(0, 4);
  const extra = account.agents.length - shown.length;
  return (
    <span className="nx-pm-faces" aria-hidden="true">
      {shown.map((ag) => (
        <span key={ag.agentId} className="nx-pm-face-chip" title={ag.name}>
          {ag.member ? (
            <Avatar m={ag.member} snapshot={snapshot} />
          ) : (
            ag.name.slice(0, 1).toUpperCase()
          )}
        </span>
      ))}
      {extra > 0 ? <b className="nx-pm-faces-more">+{extra}</b> : null}
    </span>
  );
}

function proxyHasPassword(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return Boolean(new URL(url).password);
  } catch {
    return false;
  }
}

function containsMaskedPassword(raw: string): boolean {
  return raw.includes("•••") || /%E2%80%A2%E2%80%A2%E2%80%A2/i.test(raw);
}

function AccountDetailContent({
  ui,
  account,
  allAccounts,
  canRemove,
  busyKey,
  actions,
  singleColumn,
  snapshot,
  showTraffic,
}: {
  ui: NexusUi;
  account: ProviderAccountRowModel;
  allAccounts: readonly ProviderAccountRowModel[];
  canRemove: boolean;
  busyKey: string | null;
  actions: ProviderManagementHookActions;
  singleColumn?: boolean;
  snapshot: ReturnType<typeof useNexusSnapshot>;
  showTraffic: boolean;
}) {
  const savedProxy = displayProxyUrl(account.proxyUrl);
  const hasSavedProxyPassword = proxyHasPassword(account.proxyUrl);
  const initialProxyDraft = hasSavedProxyPassword ? "" : account.proxyUrl ?? "";
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState(account.label);
  const [pauseConfirmOpen, setPauseConfirmOpen] = useState(false);
  const [proxyOpen, setProxyOpen] = useState(false);
  const [proxyDraft, setProxyDraft] = useState(initialProxyDraft);
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [moveAgentOpen, setMoveAgentOpen] = useState<string | null>(null);
  const [giveAgentOpen, setGiveAgentOpen] = useState(false);
  const closeGiveAgent = useCallback(() => setGiveAgentOpen(false), []);
  const [folderNotice, setFolderNotice] = useState<string | null>(null);

  useEffect(() => {
    setRenaming(false);
    setRenameDraft(account.label);
    setPauseConfirmOpen(false);
    setProxyOpen(false);
    setProxyDraft(initialProxyDraft);
    setProxyError(null);
    setMoveAgentOpen(null);
    setGiveAgentOpen(false);
    setFolderNotice(null);
  }, [account.id, account.label, initialProxyDraft]);

  const otherActiveSameHarness = useMemo(
    () =>
      allAccounts.filter(
        (other) =>
          other.id !== account.id &&
          sameHarness(other.raw.harness, account.raw.harness) &&
          other.stateKind === "active",
      ),
    [allAccounts, account.id, account.raw.harness],
  );

  const agentsOnOtherAccounts = useMemo(() => {
    const attachedIds = new Set<string>();
    for (const a of allAccounts) {
      if (!sameHarness(a.raw.harness, account.raw.harness)) continue;
      for (const ag of a.agents) attachedIds.add(ag.agentId);
    }
    const onOthers = allAccounts
      .filter(
        (other) =>
          other.id !== account.id &&
          sameHarness(other.raw.harness, account.raw.harness),
      )
      .flatMap((other) =>
        other.agents.map((ag) => ({
          agentId: ag.agentId,
          name: ag.name,
          fromLabel: other.label,
          member: ag.member,
        })),
      );
    const unattached: Array<{
      agentId: string;
      name: string;
      fromLabel: string;
      member: (typeof snapshot.members)[number];
    }> = [];
    for (const m of visibleMembers(snapshot.members)) {
      if (
        !m.agentId ||
        isHumanMember(m) ||
        isRemoteMember(m) ||
        attachedIds.has(m.agentId) ||
        !sameHarness(m.agent, account.raw.harness)
      ) {
        continue;
      }
      attachedIds.add(m.agentId);
      unattached.push({
        agentId: m.agentId,
        name: m.name,
        fromLabel: "No account",
        member: m,
      });
    }
    return [...onOthers, ...unattached];
  }, [allAccounts, account.id, account.raw.harness, snapshot.members]);

  const submitRename = async () => {
    const clean = renameDraft.trim();
    if (!clean || clean === account.label) {
      setRenaming(false);
      return;
    }
    await actions.renameAccount(account.id, clean);
    setRenaming(false);
  };

  const subtitleParts = [
    account.providerLabel,
    account.handle,
    account.hostDefault ? "this computer's own login" : null,
  ].filter(Boolean);

  const checking = busyKey === `check:${account.id}`;
  const pausing =
    busyKey === `pause:${account.id}` || busyKey === `resume:${account.id}`;
  const savingProxy = busyKey === `proxy:${account.id}`;

  return (
    <div
      className="nx-pm-detail"
      data-single-col={singleColumn ? "true" : undefined}
      data-testid="providers-detail"
    >
      <header className="nx-pm-dh nx-pm-detail-full">
        <span className="nx-pm-mark" data-size="lg">
          <HarnessMark harness={account.raw.harness} />
        </span>
        <div className="nx-pm-dh-text">
          {renaming ? (
            <div className="nx-pm-rename-form">
              <input
                type="text"
                className="nx-pm-rename-input"
                aria-label="Account name"
                value={renameDraft}
                maxLength={64}
                autoFocus
                onChange={(e) => setRenameDraft(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void submitRename();
                  } else if (e.key === "Escape") {
                    e.stopPropagation();
                    setRenaming(false);
                    setRenameDraft(account.label);
                  }
                }}
              />
              <button
                type="button"
                className="nx-pm-btn"
                data-tone="key"
                data-size="sm"
                disabled={busyKey !== null || !renameDraft.trim()}
                onClick={() => void submitRename()}
              >
                {busyKey === `rename:${account.id}` ? "Saving…" : "Save"}
              </button>
              <button
                type="button"
                className="nx-pm-btn"
                data-tone="quiet"
                data-size="sm"
                onClick={() => {
                  setRenaming(false);
                  setRenameDraft(account.label);
                }}
              >
                Cancel
              </button>
            </div>
          ) : (
            <h2>{account.label}</h2>
          )}
          <p className="nx-pm-sm">{subtitleParts.join(", ")}</p>
        </div>
      </header>

      {account.stateKind === "signin" ? (
        <div className="nx-pm-nt nx-pm-detail-full" role="status">
          <p>
            The sign-in has run out.
            {account.agents.length > 0
              ? ` ${account.agents.map((a) => a.name).join(", ")} cannot work until you sign in again.`
              : " Sign in again to keep using this account."}
          </p>
        </div>
      ) : account.stateKind === "drifted" ? (
        <div className="nx-pm-nt nx-pm-detail-full" role="status">
          <p>
            Its settings were changed outside Lens. Nexus still uses the ones it
            knows.
          </p>
        </div>
      ) : account.stateKind === "same_login" && account.flagText ? (
        <div className="nx-pm-nt nx-pm-detail-full" role="status">
          <p>{account.flagText}. Both draw from the same allowance.</p>
        </div>
      ) : account.stateKind === "paused" ? (
        <div className="nx-pm-nt nx-pm-detail-full" role="status">
          <p>Paused. New sessions do not use it.</p>
        </div>
      ) : null}

      <div className="nx-pm-go nx-pm-acts nx-pm-detail-full">
        {account.stateKind === "signin" ? (
          <button
            type="button"
            className="nx-pm-btn"
            data-tone="key"
            disabled={busyKey !== null}
            onClick={() => actions.openSignInSheet(account.id)}
          >
            Sign in again
          </button>
        ) : (
          <button
            type="button"
            className="nx-pm-btn"
            data-tone="key"
            disabled={busyKey !== null}
            onClick={() => void actions.refreshAccountUsage(account.id)}
          >
            {checking ? "Checking…" : "Check now"}
          </button>
        )}

        {account.stateKind !== "signin" ? (
          <button
            type="button"
            className="nx-pm-btn"
            disabled={busyKey !== null}
            onClick={() => actions.openSignInSheet(account.id)}
          >
            Sign in again
          </button>
        ) : null}

        {account.stateKind === "paused" ? (
          <button
            type="button"
            className="nx-pm-btn"
            disabled={busyKey !== null}
            onClick={() => void actions.resumeAccount(account.id)}
          >
            {pausing ? "Resuming…" : "Go on"}
          </button>
        ) : (
          <span className="nx-pm-pop-wrap">
            <button
              type="button"
              className="nx-pm-btn"
              disabled={busyKey !== null}
              aria-expanded={pauseConfirmOpen}
              onClick={() => setPauseConfirmOpen((v) => !v)}
            >
              {pausing ? "Pausing…" : "Pause"}
            </button>
            {pauseConfirmOpen ? (
              <div className="nx-pm-pop" data-align="left" role="menu">
                <p className="nx-pm-pop-head">
                  New sessions stop using {account.label}
                </p>
                <button
                  type="button"
                  className="nx-pm-pop-item"
                  onClick={() => {
                    setPauseConfirmOpen(false);
                    void actions.pauseAccount(account.id);
                  }}
                >
                  Pause it
                </button>
              </div>
            ) : null}
          </span>
        )}

        <button
          type="button"
          className="nx-pm-btn"
          disabled={busyKey !== null || renaming}
          onClick={() => {
            setRenameDraft(account.label);
            setRenaming(true);
          }}
        >
          Rename
        </button>
      </div>

      {account.windows.length > 0 ? (
        <section className="nx-pm-section nx-pm-detail-full">
          <h3>What is left</h3>
          {account.windows.map((win) => (
            <div key={win.label} className="nx-pm-wn">
              <span>{win.label}</span>
              <b>
                {win.percentLeft !== null ? `${win.percentLeft}% left` : "Unknown"}
              </b>
              <span className="nx-pm-tk" data-tone={win.tone}>
                <BarFill percent={win.percentLeft ?? 0} />
              </span>
              {win.resetPhrase ? (
                <span className="nx-pm-fa">{win.resetPhrase}</span>
              ) : null}
            </div>
          ))}
          <p className="nx-pm-fa">
            {observedLabel(account.observedAt, account.staleUsage)}
          </p>
        </section>
      ) : (
        <p className="nx-pm-sm nx-pm-detail-full">
          This provider does not report a remaining allowance.
        </p>
      )}

      <section className="nx-pm-section">
        <h3>Agents on it</h3>
        {account.agents.length === 0 ? (
          <p className="nx-pm-sm">Nobody.</p>
        ) : (
          account.agents.map((ag) => (
            <div key={ag.agentId} className="nx-pm-ln">
              <button
                type="button"
                className="nx-pm-who"
                disabled={!ag.member}
                onClick={() => {
                  if (ag.member) actions.openAgentProfile(ag.member);
                }}
              >
                <span className="nx-pm-face-chip" data-size="md">
                  {ag.member ? (
                    <Avatar m={ag.member} snapshot={snapshot} />
                  ) : (
                    ag.name.slice(0, 1).toUpperCase()
                  )}
                </span>
                <span className="nx-pm-ln-grow">
                  <span className="nx-pm-nm nx-pm-cut">{ag.name}</span>
                  <span className="nx-pm-sm nx-pm-cut">{ag.subtitle}</span>
                </span>
              </button>
              {ag.canRestart && ag.member ? (
                <button
                  type="button"
                  className="nx-pm-btn"
                  data-size="sm"
                  disabled={busyKey !== null}
                  onClick={() => void actions.restartAgent(ag.member!)}
                >
                  {busyKey === `restart:${ag.member.agentId ?? ag.member.name}`
                    ? "Restarting…"
                    : "Start again"}
                </button>
              ) : null}
              <span className="nx-pm-pop-wrap">
                <button
                  type="button"
                  className="nx-pm-btn"
                  data-size="sm"
                  disabled={busyKey !== null}
                  aria-expanded={moveAgentOpen === ag.agentId}
                  onClick={() =>
                    setMoveAgentOpen((cur) =>
                      cur === ag.agentId ? null : ag.agentId,
                    )
                  }
                >
                  {busyKey === `move:${ag.agentId}` ? "Moving…" : "Move"}
                </button>
                {moveAgentOpen === ag.agentId ? (
                  <div className="nx-pm-pop" role="menu">
                    <p className="nx-pm-pop-head">{ag.name} runs on</p>
                    {otherActiveSameHarness.map((target) => (
                      <button
                        key={target.id}
                        type="button"
                        className="nx-pm-pop-item"
                        onClick={() => {
                          setMoveAgentOpen(null);
                          void actions.moveAgent(ag.agentId, target.id);
                        }}
                      >
                        <span className="nx-pm-cut">{target.label}</span>
                        {target.lowestPercentLeft !== null ? (
                          <b>{target.lowestPercentLeft}%</b>
                        ) : null}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="nx-pm-pop-item"
                      onClick={() => {
                        setMoveAgentOpen(null);
                        void actions.detachAgent(ag.agentId, account.raw.harness);
                      }}
                    >
                      Take it off
                    </button>
                    <button
                      type="button"
                      className="nx-pm-pop-item"
                      onClick={() => {
                        setMoveAgentOpen(null);
                        actions.openAddSheet(account.providerKey);
                      }}
                    >
                      Add another account
                    </button>
                  </div>
                ) : null}
              </span>
            </div>
          ))
        )}

        <span className="nx-pm-pop-wrap nx-pm-give-btn">
          <button
            type="button"
            className="nx-pm-btn"
            disabled={busyKey !== null}
            aria-expanded={giveAgentOpen}
            onClick={() => setGiveAgentOpen((v) => !v)}
          >
            <Plus size={14} aria-hidden="true" />
            Give it an agent
          </button>
          {giveAgentOpen ? (
            <AgentForAccount
              agents={agentsOnOtherAccounts}
              providerLabel={account.providerLabel}
              snapshot={snapshot}
              close={closeGiveAgent}
              choose={(agentId) => {
                closeGiveAgent();
                void actions.moveAgent(agentId, account.id);
              }}
            />
          ) : null}
        </span>
      </section>

      <section className="nx-pm-section">
        <h3>Settings</h3>
        <label className="nx-pm-ln">
          <span className="nx-pm-ln-grow">
            <span className="nx-pm-nm">In the side rail</span>
            <span className="nx-pm-sm">
              What is left stands below your projects
            </span>
          </span>
          <span className="nx-pm-switch">
            <input
              type="checkbox"
              role="switch"
              checked={account.pinnedInRail}
              disabled={account.lowestPercentLeft === null}
              onChange={() => actions.toggleRailPin(account.id)}
            />
            <span className="nx-pm-sw-track" aria-hidden="true" />
          </span>
        </label>

        <div className="nx-pm-ln">
          <span className="nx-pm-ln-grow">
            <span className="nx-pm-nm">Way to the provider</span>
            <span className="nx-pm-sm nx-pm-cut">
              {savedProxy || "Straight from this computer"}
            </span>
          </span>
          <span className="nx-pm-pop-wrap">
            <button
              type="button"
              className="nx-pm-btn"
              data-size="sm"
              disabled={busyKey !== null}
              aria-expanded={proxyOpen}
              onClick={() => {
                setProxyDraft(initialProxyDraft);
                setProxyError(null);
                setProxyOpen((v) => !v);
              }}
            >
              {savingProxy ? "Saving…" : "Change"}
            </button>
            {proxyOpen ? (
              <div className="nx-pm-pop" role="dialog" aria-label="Own way to the provider">
                <p className="nx-pm-pop-head">Own way to the provider</p>
                <div className="nx-pm-pop-form">
                  <input
                    type="url"
                    className="nx-pm-input"
                    placeholder={
                      hasSavedProxyPassword
                        ? "Enter full proxy URL to replace"
                        : "http://address:port"
                    }
                    aria-label="Address"
                    value={proxyDraft}
                    onChange={(e) => {
                      setProxyDraft(e.currentTarget.value);
                      setProxyError(null);
                    }}
                  />
                  <button
                    type="button"
                    className="nx-pm-btn"
                    data-tone="key"
                    data-size="sm"
                    disabled={busyKey !== null}
                    onClick={() => {
                      const trimmed = proxyDraft.trim();
                      if (trimmed === initialProxyDraft.trim()) {
                        setProxyError(null);
                        setProxyOpen(false);
                        return;
                      }
                      if (containsMaskedPassword(trimmed)) {
                        setProxyError(
                          "Re-enter the full proxy URL with its password to update it.",
                        );
                        return;
                      }
                      const parsed = parseProxyUrl(proxyDraft);
                      if ("error" in parsed) {
                        setProxyError(parsed.error);
                        return;
                      }
                      setProxyError(null);
                      setProxyOpen(false);
                      void actions.setAccountProxy(account.id, parsed.value);
                    }}
                  >
                    Save
                  </button>
                  {savedProxy ? (
                    <button
                      type="button"
                      className="nx-pm-btn"
                      data-size="sm"
                      disabled={busyKey !== null}
                      onClick={() => {
                        setProxyError(null);
                        setProxyOpen(false);
                        void actions.setAccountProxy(account.id, null);
                      }}
                    >
                      Use direct
                    </button>
                  ) : null}
                </div>
                {proxyError ? (
                  <p className="nx-pm-fa" role="alert">
                    {proxyError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </span>
        </div>

        <div className="nx-pm-ln">
          <span className="nx-pm-ln-grow">
            <span className="nx-pm-nm">Kept in</span>
            <span className="nx-pm-sm">
              {account.hostDefault
                ? "The place where the program itself keeps it"
                : "A folder of its own"}
            </span>
            {folderNotice ? (
              <span className="nx-pm-fa">{folderNotice}</span>
            ) : null}
          </span>
          {!account.hostDefault ? (
            <button
              type="button"
              className="nx-pm-btn"
              data-size="sm"
              onClick={() => {
                setFolderNotice(null);
                void showKeptAccountFolderCommand(ui, account.id).catch(() =>
                  setFolderNotice("Lens could not open the folder."),
                );
              }}
            >
              Open
            </button>
          ) : null}
        </div>

        {showTraffic ? (
          <button
            type="button"
            className="nx-pm-ln"
            onClick={() => actions.openTrafficSheet(account.id)}
          >
            <span className="nx-pm-ln-grow">
              <span className="nx-pm-nm">Requests today</span>
              <span className="nx-pm-sm">
                {account.stateKind === "signin" || account.stateKind === "paused"
                  ? "None"
                  : "See requests and rules"}
              </span>
            </span>
            <ChevronRight size={15} aria-hidden="true" />
          </button>
        ) : null}

        {account.hostDefault ? (
          <p className="nx-pm-sm">
            This login belongs to the computer. You can sign it out, but not
            remove it.
          </p>
        ) : canRemove ? (
          <button
            type="button"
            className="nx-pm-btn nx-pm-rm-btn"
            data-tone="danger"
            disabled={busyKey !== null}
            onClick={() => actions.openRemoveSheet(account.id)}
          >
            <Trash2 size={14} aria-hidden="true" />
            Remove
          </button>
        ) : null}
      </section>
    </div>
  );
}

export interface ProviderManagementDecoProps {
  ui: NexusUi;
  initialAccountId?: string | null;
  addAccountRequest?: string;
  reSignInRequest?: { key: string; accountId: string; harness: string };
  onAccountRequestHandled?: () => void;
}

export function ProviderManagementDeco({
  ui,
  initialAccountId,
  addAccountRequest,
  reSignInRequest,
  onAccountRequestHandled,
}: ProviderManagementDecoProps) {
  const look = useSettingsLook();
  const snapshot = useNexusSnapshot(ui.store);
  const { state, actions } = useProviderManagement(ui, { initialAccountId });
  const { model, sheet, busyKey, notice } = state;
  const phone = usePhoneLayout();
  // Proxy request activity is read through Nexus discovery to the Gateway,
  // also while chats run over the bridge. In bridge mode show these screens
  // when Nexus reports a local Gateway address; otherwise only while connected
  // and not offline. They follow Gateway on/off while Settings stays open.
  const showTraffic = canReadProxyActivity(snapshot);

  useEffect(() => {
    look?.onInner?.(true);
    return () => look?.onInner?.(false);
  }, [look]);

  const [needsMenuOpen, setNeedsMenuOpen] = useState(false);
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const [reliefMenuOpen, setReliefMenuOpen] = useState(false);
  const [railAddOpen, setRailAddOpen] = useState(false);

  const handledRequestKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (addAccountRequest && handledRequestKeyRef.current !== `add:${addAccountRequest}`) {
      handledRequestKeyRef.current = `add:${addAccountRequest}`;
      actions.openAddSheet(null);
      onAccountRequestHandled?.();
    } else if (
      reSignInRequest &&
      handledRequestKeyRef.current !== `re:${reSignInRequest.key}`
    ) {
      handledRequestKeyRef.current = `re:${reSignInRequest.key}`;
      actions.openSignInSheet(reSignInRequest.accountId);
      onAccountRequestHandled?.();
    }
  }, [addAccountRequest, reSignInRequest, actions, onAccountRequestHandled]);

  // Escape closes popovers or sheets, respecting defaultPrevented
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (needsMenuOpen || toolsMenuOpen || reliefMenuOpen || railAddOpen) {
        setNeedsMenuOpen(false);
        setToolsMenuOpen(false);
        setReliefMenuOpen(false);
        setRailAddOpen(false);
        return;
      }
      if (sheet.kind !== "none" && sheet.kind !== "add" && sheet.kind !== "signin" && sheet.kind !== "remove") {
        actions.closeSheet();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [needsMenuOpen, toolsMenuOpen, reliefMenuOpen, railAddOpen, sheet.kind, actions]);

  const days = useMemo(() => nextSevenDayLabels(), []);
  const signInHost = useMemo(() => signInHostFromUi(ui), [ui]);
  const managerClient = useMemo(
    () => (ui.ctx?.backend ? createNexusManagerClient(ui.ctx.backend, { waitForLocalSource: () => typeof ui.waitForLocalAgentSource === "function" ? ui.waitForLocalAgentSource(null, null) : Promise.resolve("remote" as const) }) : null),
    [ui.ctx?.backend],
  );

  const accountById = useMemo(
    () => new Map(model.accounts.map((a) => [a.id, a])),
    [model.accounts],
  );

  const groupsByKey = useMemo(
    () => new Map(model.groups.map((g) => [g.providerKey, g])),
    [model.groups],
  );

  const leftGroups = useMemo(() => {
    const picked: ProviderGroupModel[] = [];
    const claude = groupsByKey.get("claude");
    const codex = groupsByKey.get("codex");
    if (claude) picked.push(claude);
    if (codex) picked.push(codex);
    for (const g of model.groups) {
      if (
        g.providerKey !== "claude" &&
        g.providerKey !== "codex" &&
        g.providerKey !== "antigravity" &&
        g.providerKey !== "opencode"
      ) {
        picked.push(g);
      }
    }
    return picked;
  }, [groupsByKey, model.groups]);

  const antigravityGroup = groupsByKey.get("antigravity") ?? null;
  const openCodeGroup = groupsByKey.get("opencode") ?? null;

  const renderProviderCard = (group: ProviderGroupModel) => {
    const expanded = state.expandedProviders.has(group.providerKey);
    const limit = expanded ? group.accounts.length : group.accounts.length > 4 ? 3 : 4;
    const shown = group.accounts.slice(0, limit);
    return (
      <section
        key={group.providerKey}
        className="nx-pm-tile"
        data-provider={group.providerKey}
      >
        <header className="nx-pm-tile-head">
          <span className="nx-pm-mark">
            <HarnessMark harness={group.providerKey === "antigravity" ? "agy" : group.providerKey} />
          </span>
          <h2>
            <button
              type="button"
              title={`Set up ${group.providerLabel}`}
              onClick={() =>
                actions.openHarness(
                  group.providerKey === "antigravity" ? "agy" : group.providerKey,
                )
              }
            >
              {group.providerLabel}
            </button>
          </h2>
          <button
            type="button"
            className="nx-pm-btn nx-pm-head-end"
            data-tone="quiet"
            data-size="sm"
            data-icon-only="true"
            aria-label={`Add an account for ${group.providerLabel}`}
            title="Add an account"
            onClick={() => actions.openAddSheet(group.providerKey)}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        </header>

        {group.accounts.length >= 2 ? (
          <p className="nx-pm-experimental-note">Several accounts: experimental</p>
        ) : null}

        {group.hasMeasuredAllowance ? (
          <div className="nx-pm-days" aria-hidden="true">
            {days.map((d) => (
              <i key={d}>{d}</i>
            ))}
          </div>
        ) : null}

        {shown.map((acct) => {
          const showWave =
            acct.weeklyPercentLeft !== null &&
            acct.stateKind !== "paused" &&
            acct.stateKind !== "same_login" &&
            acct.stateKind !== "signin";
          const subWarn =
            acct.stateKind === "active" &&
            !acct.flagText &&
            acct.shortPercentLeft !== null &&
            acct.shortPercentLeft <= model.warnThreshold;
          return (
            <button
              key={acct.id}
              type="button"
              className="nx-pm-row"
              data-state={acct.stateKind}
              data-paused={acct.stateKind === "paused" ? "true" : undefined}
              onClick={() => actions.openAccount(acct.id)}
            >
              <span className="nx-pm-row-info">
                <span className="nx-pm-nm nx-pm-cut">{acct.label}</span>
                <span
                  className="nx-pm-sm nx-pm-cut"
                  data-warn={subWarn ? "true" : undefined}
                >
                  {acct.subtitle}
                </span>
              </span>
              <AgentFaceCluster account={acct} snapshot={snapshot} />
              {acct.weeklyPercentLeft !== null && acct.stateKind !== "signin" ? (
                <b className="nx-pm-pct" data-tone={acct.tone}>
                  {acct.weeklyPercentLeft}
                  <small>%</small>
                </b>
              ) : (
                <span />
              )}
              {showWave ? <AllowanceWave account={acct} /> : null}
            </button>
          );
        })}

        {group.accounts.length > shown.length ? (
          <button
            type="button"
            className="nx-pm-btn nx-pm-show-all"
            data-tone="quiet"
            data-size="sm"
            onClick={() => actions.toggleProviderExpanded(group.providerKey)}
          >
            Show all {group.accounts.length}
          </button>
        ) : null}
      </section>
    );
  };

  const signInTarget: SignInTarget | null = useMemo(() => {
    if (sheet.kind === "add") {
      return sheet.providerKey
        ? {
            harness:
              sheet.providerKey === "antigravity" ? "agy" : sheet.providerKey,
          }
        : {};
    }
    if (sheet.kind === "signin") {
      const acct = accountById.get(sheet.accountId);
      if (acct) {
        return {
          account: {
            id: acct.id,
            label: acct.label,
            harness: acct.raw.harness,
          },
        };
      }
      return {};
    }
    return null;
  }, [sheet, accountById]);

  const sheetAccount =
    sheet.kind === "account" || sheet.kind === "remove"
      ? (accountById.get(sheet.accountId) ?? null)
      : null;

  const unpinnedActive = useMemo(
    () =>
      model.accounts.filter(
        (a) =>
          !a.pinnedInRail &&
          a.raw.status === "active" &&
          a.lowestPercentLeft !== null,
      ),
    [model.accounts],
  );

  const trafficBars = useMemo(
    () =>
      model.traffic.bars.length > 0
        ? model.traffic.bars
        : Array.from({ length: 24 }, () => 4),
    [model.traffic.bars],
  );

  const filteredTrafficRoutes = useMemo(() => {
    if (sheet.kind !== "traffic" || !sheet.accountId) return model.traffic.routes;
    const acct = accountById.get(sheet.accountId);
    if (!acct) return model.traffic.routes;
    const labelNeedle = `${acct.providerLabel}, ${acct.label}`;
    return model.traffic.routes.filter((r) => r.accountLabel === labelNeedle);
  }, [sheet, model.traffic.routes, accountById]);

  return (
    <div className="nx-pm-shell" data-testid="providers-deco-page">
      <div className="nx-pm-pane" data-view={state.view}>
        {!phone && <PageMotion page={state.view} />}
        {phone ? <PhoneProviders state={state} actions={actions} /> : <header className="nx-pm-head">
          <div className="nx-pm-head-title">
          <h1>Provider Management</h1>
          {!state.loading && !state.unavailable ? (
            <p className="nx-pm-summary">
              {model.totalCount}{" "}
              {model.totalCount === 1 ? "account" : "accounts"}
              {model.needsYou.length > 0 ? (
                <>
                  {", "}
                  <span className="nx-pm-pop-wrap">
                    <button
                      type="button"
                      className="nx-pm-wt"
                      aria-expanded={needsMenuOpen}
                      onClick={() => setNeedsMenuOpen((v) => !v)}
                    >
                      {model.needsYou.length}{" "}
                      {model.needsYou.length === 1 ? "needs" : "need"} you
                    </button>
                    {needsMenuOpen ? (
                      <div className="nx-pm-pop" data-align="left" role="menu">
                        <p className="nx-pm-pop-head">Needs you</p>
                        {model.needsYou.map((acct) => (
                          <button
                            key={acct.id}
                            type="button"
                            className="nx-pm-pop-item"
                            onClick={() => {
                              setNeedsMenuOpen(false);
                              actions.openAccount(acct.id);
                            }}
                          >
                            <span className="nx-pm-cut">
                              {acct.providerLabel}, {acct.label}
                            </span>
                            <b>
                              {acct.stateKind === "signin"
                                ? "sign in"
                                : acct.stateKind === "drifted"
                                  ? "changed"
                                  : acct.lowestPercentLeft !== null
                                    ? `${acct.lowestPercentLeft}%`
                                    : ""}
                            </b>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </span>
                </>
              ) : null}
            </p>
          ) : null}
          </div>

          <div className="nx-pm-controls">
          <div className="nx-pm-vw" role="group" aria-label="View">
            <button
              type="button"
              aria-pressed={state.view === "cards"}
              onClick={() => actions.setView("cards")}
            >
              <LayoutGrid size={15} aria-hidden="true" />
              <span>Cards</span>
            </button>
            <button
              type="button"
              aria-pressed={state.view === "list"}
              onClick={() => actions.setView("list")}
            >
              <List size={15} aria-hidden="true" />
              <span>List</span>
            </button>
          </div>

          <label className="nx-pm-find">
            <Search size={14} aria-hidden="true" />
            <input
              type="text"
              placeholder="Find an account or agent"
              aria-label="Find an account or agent"
              value={state.search}
              onChange={(e) => actions.setSearch(e.currentTarget.value)}
            />
          </label>

          <span className="nx-pm-pop-wrap">
            <button
              type="button"
              className="nx-pm-btn"
              data-icon-only="true"
              aria-label="More"
              title="More"
              aria-expanded={toolsMenuOpen}
              onClick={() => setToolsMenuOpen((v) => !v)}
            >
              <MoreHorizontal size={16} aria-hidden="true" />
            </button>
            {toolsMenuOpen ? (
              <div className="nx-pm-pop" role="menu">
                <button
                  type="button"
                  className="nx-pm-pop-item"
                  disabled={busyKey !== null}
                  onClick={() => {
                    setToolsMenuOpen(false);
                    void actions.refreshAllUsage();
                  }}
                >
                  {busyKey === "check:all"
                    ? "Checking accounts…"
                    : "Check all accounts now"}
                </button>
                <button
                  type="button"
                  className="nx-pm-pop-item"
                  onClick={() => {
                    setToolsMenuOpen(false);
                    actions.openRailSheet();
                  }}
                >
                  Side rail and warnings
                </button>
                {showTraffic ? (
                  <button
                    type="button"
                    className="nx-pm-pop-item"
                    onClick={() => {
                      setToolsMenuOpen(false);
                      actions.openTrafficSheet(null);
                    }}
                  >
                    Requests and rules
                  </button>
                ) : null}
              </div>
            ) : null}
          </span>

          <button
            type="button"
            className="nx-pm-btn"
            data-tone="key"
            onClick={() => actions.openAddSheet(null)}
          >
            <Plus size={15} aria-hidden="true" />
            Add a provider
          </button>
          </div>
        </header>}

        {state.loading ? (
          <div className="nx-pm-bt" aria-busy="true" data-testid="providers-loading">
            <div className="nx-pm-skel-block nx-pm-skel-hero" />
            <div className="nx-pm-skel-block nx-pm-skel-card" />
            <div className="nx-pm-skel-block nx-pm-skel-card" />
          </div>
        ) : state.unavailable ? (
          <section className="nx-pm-state-box" data-testid="providers-unavailable">
            <h2>Provider accounts are unavailable</h2>
            <p>
              Lens could not read accounts from Nexus right now. Check your
              connection and try again.
            </p>
            <button
              type="button"
              className="nx-pm-btn"
              data-tone="key"
              onClick={() => getAgentAccountStore(ui).ensureLoaded()}
            >
              Try again
            </button>
          </section>
        ) : phone ? null : state.view === "cards" ? (
          <div key="cards" className="nx-pm-bt" data-testid="providers-cards">
            <section className="nx-pm-tile nx-pm-hero" data-testid="providers-hero">
              <div>
                {model.hero.kind !== "empty" ? (
                  <p className="nx-pm-hero-prov">
                    <span className="nx-pm-mark">
                      <HarnessMark harness={model.hero.account.raw.harness} />
                    </span>
                    {model.hero.kind === "tight"
                      ? model.hero.account.label
                      : `${model.hero.account.providerLabel}, ${model.hero.account.label}`}
                  </p>
                ) : null}
                <h2>{model.hero.headline}</h2>
                <p className="nx-pm-hero-body">{model.hero.body}</p>
                {model.hero.kind !== "empty" ? (() => {
                  const hero = model.hero;
                  const heroAcc = hero.account;
                  return (
                    <div className="nx-pm-go">
                      <button
                        type="button"
                        className="nx-pm-btn"
                        data-tone="key"
                        onClick={() => actions.openAccount(heroAcc.id)}
                      >
                        Open
                      </button>
                      {hero.kind === "tight" && heroAcc.agents.length > 0 ? (
                        <span className="nx-pm-pop-wrap">
                          <button
                            type="button"
                            className="nx-pm-btn"
                            disabled={busyKey !== null}
                            aria-expanded={reliefMenuOpen}
                            onClick={() => setReliefMenuOpen((v) => !v)}
                          >
                            {busyKey === "move:all"
                              ? "Moving agents…"
                              : "Move its agents"}
                          </button>
                          {reliefMenuOpen ? (
                            <div className="nx-pm-pop" data-align="left" role="menu">
                              <p className="nx-pm-pop-head">
                                {hero.reliefTargets.length > 0
                                  ? `Move ${heroAcc.agents.map((a) => a.name).join(", ")} to`
                                  : `There is no other ${heroAcc.providerLabel} account with something left`}
                              </p>
                              {hero.reliefTargets.map((target) => (
                                <button
                                  key={target.id}
                                  type="button"
                                  className="nx-pm-pop-item"
                                  onClick={() => {
                                    setReliefMenuOpen(false);
                                    void actions.moveAllAgents(
                                      heroAcc.agents.map((a) => a.agentId),
                                      target.id,
                                    );
                                  }}
                                >
                                  <span className="nx-pm-cut">{target.label}</span>
                                  {target.lowestPercentLeft !== null ? (
                                    <b>{target.lowestPercentLeft}%</b>
                                  ) : null}
                                </button>
                              ))}
                              <button
                                type="button"
                                className="nx-pm-pop-item"
                                onClick={() => {
                                  setReliefMenuOpen(false);
                                  actions.openAddSheet(heroAcc.providerKey);
                                }}
                              >
                                Add another account
                              </button>
                            </div>
                          ) : null}
                        </span>
                      ) : null}
                    </div>
                  );
                })() : (
                  <div className="nx-pm-go">
                    <button
                      type="button"
                      className="nx-pm-btn"
                      data-tone="key"
                      onClick={() => actions.openAddSheet(null)}
                    >
                      <Plus size={14} aria-hidden="true" />
                      Add a provider
                    </button>
                  </div>
                )}
                {model.hero.kind === "tight" && model.hero.nextAccount ? (() => {
                  const nextAcc = model.hero.nextAccount;
                  return (
                    <button
                      type="button"
                      className="nx-pm-hero-next"
                      onClick={() => actions.openAccount(nextAcc.id)}
                    >
                      Then {nextAcc.providerLabel},{" "}
                      {nextAcc.lowestPercentLeft ?? 0}% left
                    </button>
                  );
                })() : null}
              </div>
              {model.hero.kind !== "empty" ? (
                <AllowanceWave account={model.hero.account} big />
              ) : null}
            </section>

            <section className="nx-pm-tile nx-pm-next-card">
              <header className="nx-pm-tile-head">
                <h2>Filled again next</h2>
              </header>
              {model.filledNext.length === 0 ? (
                <p className="nx-pm-sm">Nothing is waiting.</p>
              ) : (
                model.filledNext.map((item) => (
                  <button
                    key={`${item.account.id}-${item.windowLabel}`}
                    type="button"
                    className="nx-pm-nx"
                    onClick={() => actions.openAccount(item.account.id)}
                  >
                    <span className="nx-pm-mark">
                      <HarnessMark harness={item.account.raw.harness} />
                    </span>
                    <span className="nx-pm-cut">{item.account.label}</span>
                    <b>{item.windowLabel}</b>
                  </button>
                ))
              )}
            </section>

            <div className="nx-pm-col">
              {leftGroups.map((group) => renderProviderCard(group))}
            </div>

            <div className="nx-pm-col">
              {antigravityGroup ? renderProviderCard(antigravityGroup) : null}
              <div className="nx-pm-cr">
                {openCodeGroup ? renderProviderCard(openCodeGroup) : null}
                {showTraffic && !state.search.trim() ? (
                  <button
                    type="button"
                    className="nx-pm-tile nx-pm-traffic-tile"
                    onClick={() => actions.openTrafficSheet(null)}
                  >
                    <header className="nx-pm-tile-head">
                      <h2>Requests today</h2>
                      <b className="nx-pm-traffic-total">
                        {model.traffic.available
                          ? model.traffic.requestsTotal.toLocaleString("en-US")
                          : "—"}
                      </b>
                    </header>
                    <span className="nx-pm-hs" aria-hidden="true">
                      {trafficBars.map((val, idx) => (
                        <i key={idx} style={{ height: `${val}%` }} />
                      ))}
                    </span>
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        ) : (
          <div key="list" className="nx-pm-room" data-testid="providers-list">
            <nav className="nx-pm-list" aria-label="Accounts">
              {(() => {
                const filteredSet = new Set(model.filteredAccounts.map((a) => a.id));
                const needRows = model.needsYou.filter((a) => filteredSet.has(a.id));
                const needIds = new Set(needRows.map((a) => a.id));
                const renderRow = (acct: ProviderAccountRowModel) => (
                  <button
                    key={acct.id}
                    type="button"
                    className="nx-pm-li"
                    data-tone={acct.tone}
                    data-state={acct.stateKind}
                    data-paused={acct.stateKind === "paused" ? "true" : undefined}
                    aria-current={
                      state.selectedAccount?.id === acct.id ? "true" : undefined
                    }
                    onClick={() => actions.openAccount(acct.id)}
                  >
                    <span className="nx-pm-mark">
                      <HarnessMark harness={acct.raw.harness} />
                    </span>
                    <span className="nx-pm-ln-grow">
                      <span className="nx-pm-nm nx-pm-cut">{acct.label}</span>
                      <span className="nx-pm-sm nx-pm-cut">
                        {acct.lowestPercentLeft === null ||
                        acct.stateKind === "paused"
                          ? acct.statusWord
                          : acct.flagText || acct.providerLabel}
                      </span>
                    </span>
                    <b className="nx-pm-li-pct">
                      {acct.lowestPercentLeft !== null &&
                      acct.stateKind !== "paused"
                        ? `${acct.lowestPercentLeft}%`
                        : ""}
                    </b>
                  </button>
                );

                return (
                  <>
                    {needRows.length > 0 ? (
                      <>
                        <h3>Needs you</h3>
                        {needRows.map(renderRow)}
                      </>
                    ) : null}
                    {model.groups.map((group) => {
                      const rest = group.accounts.filter((a) => !needIds.has(a.id));
                      if (rest.length === 0) return null;
                      const expanded = state.expandedProviders.has(group.providerKey);
                      const limit = expanded || rest.length < 8 ? rest.length : 5;
                      return (
                        <div key={group.providerKey}>
                          <h3>{group.providerLabel}</h3>
                          {rest.slice(0, limit).map(renderRow)}
                          {rest.length > limit ? (
                            <button
                              type="button"
                              className="nx-pm-btn nx-pm-show-all"
                              data-tone="quiet"
                              data-size="sm"
                              onClick={() =>
                                actions.toggleProviderExpanded(group.providerKey)
                              }
                            >
                              Show all {rest.length}
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                    {model.filteredAccounts.length === 0 ? (
                      <p className="nx-pm-sm">Nothing found.</p>
                    ) : null}
                  </>
                );
              })()}
            </nav>

            <article className="nx-pm-one">
              {state.selectedAccount ? (
                <AccountDetailContent
                  ui={ui}
                  account={state.selectedAccount}
                  allAccounts={model.accounts}
                  canRemove={model.canRemove}
                  busyKey={busyKey}
                  actions={actions}
                  snapshot={snapshot}
                  showTraffic={showTraffic}
                />
              ) : (
                <p className="nx-pm-sm">Choose an account on the left.</p>
              )}
            </article>
          </div>
        )}
      </div>

      {/* Account detail slide-over sheet (Cards view) */}
      {sheet.kind === "account" && sheetAccount ? (
        <DetailSheet of="nx-pm" label={sheetAccount.label} testid="providers-account-sheet" onClose={actions.closeSheet}>
            <AccountDetailContent
              ui={ui}
              account={sheetAccount}
              allAccounts={model.accounts}
              canRemove={model.canRemove}
              busyKey={busyKey}
              actions={actions}
              singleColumn
              snapshot={snapshot}
              showTraffic={showTraffic}
            />
        </DetailSheet>
      ) : null}

      {/* Side rail and warnings sheet */}
      {sheet.kind === "rail" ? (
        <DetailSheet of="nx-pm" label="Side rail and warnings" testid="providers-rail-sheet" onClose={actions.closeSheet}>
            <h2 className="nx-pm-sheet-title">Side rail and warnings</h2>

            <section className="nx-pm-section">
              <h3>Below your projects</h3>
              {model.railPinnedIds.length === 0 ? (
                <p className="nx-pm-sm">Nothing yet.</p>
              ) : (
                model.railPinnedIds.map((id, idx) => {
                  const acct = accountById.get(id);
                  if (!acct) return null;
                  return (
                    <div key={id} className="nx-pm-ln">
                      <span className="nx-pm-mark">
                        <HarnessMark harness={acct.raw.harness} />
                      </span>
                      <span className="nx-pm-nm nx-pm-cut nx-pm-ln-grow">
                        {acct.label}
                      </span>
                      <span
                        className="nx-pm-tk"
                        data-compact="true"
                        data-tone={acct.tone}
                      >
                        <BarFill percent={acct.lowestPercentLeft ?? 0} />
                      </span>
                      <b className="nx-pm-rail-pct">
                        {acct.lowestPercentLeft !== null
                          ? `${acct.lowestPercentLeft}%`
                          : "—"}
                      </b>
                      <button
                        type="button"
                        className="nx-pm-btn"
                        data-tone="quiet"
                        data-size="sm"
                        data-icon-only="true"
                        disabled={idx === 0}
                        aria-label={`Move ${acct.label} up`}
                        onClick={() => actions.moveRailPinUp(id)}
                      >
                        <ArrowUp size={13} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="nx-pm-btn"
                        data-tone="quiet"
                        data-size="sm"
                        data-icon-only="true"
                        aria-label={`Take ${acct.label} out`}
                        onClick={() => actions.toggleRailPin(id)}
                      >
                        <X size={13} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              )}

              {unpinnedActive.length > 0 ? (
                <span className="nx-pm-pop-wrap nx-pm-give-btn">
                  <button
                    type="button"
                    className="nx-pm-btn"
                    aria-expanded={railAddOpen}
                    onClick={() => setRailAddOpen((v) => !v)}
                  >
                    <Plus size={14} aria-hidden="true" />
                    Add
                  </button>
                  {railAddOpen ? (
                    <div className="nx-pm-pop" data-align="left" role="menu">
                      {unpinnedActive.slice(0, 12).map((acct) => (
                        <button
                          key={acct.id}
                          type="button"
                          className="nx-pm-pop-item"
                          onClick={() => {
                            setRailAddOpen(false);
                            actions.toggleRailPin(acct.id);
                          }}
                        >
                          <span className="nx-pm-cut">
                            {acct.providerLabel}, {acct.label}
                          </span>
                          {acct.lowestPercentLeft !== null ? (
                            <b>{acct.lowestPercentLeft}%</b>
                          ) : null}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </span>
              ) : null}
            </section>

            <section className="nx-pm-section">
              <h3>Tell me when this much is left</h3>
              <div className="nx-pm-ln">
                <span className="nx-pm-nm nx-pm-ln-grow">First</span>
                <span className="nx-pm-num">
                  <button
                    type="button"
                    className="nx-pm-btn"
                    data-tone="quiet"
                    data-size="sm"
                    data-icon-only="true"
                    aria-label="Less first warning"
                    onClick={() => actions.stepThreshold("warn", -5)}
                  >
                    <Minus size={13} aria-hidden="true" />
                  </button>
                  <b>{model.warnThreshold}%</b>
                  <button
                    type="button"
                    className="nx-pm-btn"
                    data-tone="quiet"
                    data-size="sm"
                    data-icon-only="true"
                    aria-label="More first warning"
                    onClick={() => actions.stepThreshold("warn", 5)}
                  >
                    <Plus size={13} aria-hidden="true" />
                  </button>
                </span>
              </div>
              <div className="nx-pm-ln">
                <span className="nx-pm-nm nx-pm-ln-grow">
                  Again, with the agents on it
                </span>
                <span className="nx-pm-num">
                  <button
                    type="button"
                    className="nx-pm-btn"
                    data-tone="quiet"
                    data-size="sm"
                    data-icon-only="true"
                    aria-label="Less urgent warning"
                    onClick={() => actions.stepThreshold("alert", -5)}
                  >
                    <Minus size={13} aria-hidden="true" />
                  </button>
                  <b>{model.alertThreshold}%</b>
                  <button
                    type="button"
                    className="nx-pm-btn"
                    data-tone="quiet"
                    data-size="sm"
                    data-icon-only="true"
                    aria-label="More urgent warning"
                    onClick={() => actions.stepThreshold("alert", 5)}
                  >
                    <Plus size={13} aria-hidden="true" />
                  </button>
                </span>
              </div>
            </section>
        </DetailSheet>
      ) : null}

      {/* Traffic & rules sheet */}
      {showTraffic && sheet.kind === "traffic" ? (
        <DetailSheet of="nx-pm" label="Requests today" testid="providers-traffic-sheet" onClose={actions.closeSheet}>
            <h2 className="nx-pm-sheet-title">Requests today</h2>
            <p className="nx-pm-sm">
              {sheet.accountId && accountById.get(sheet.accountId)
                ? `${accountById.get(sheet.accountId)!.providerLabel}, ${accountById.get(sheet.accountId)!.label}`
                : "All accounts, counted where they leave this computer"}
            </p>
            <div className="nx-pm-hs" data-tall="true" aria-hidden="true">
              {trafficBars.map((val, idx) => (
                <i key={idx} style={{ height: `${val}%` }} />
              ))}
            </div>
            <div className="nx-pm-ends">
              <span>0:00</span>
              <span>
                {model.traffic.available
                  ? `${model.traffic.requestsTotal.toLocaleString("en-US")}${model.traffic.errorsTotal > 0 ? `, of these ${model.traffic.errorsTotal} went wrong` : ""}`
                  : "Not available right now"}
              </span>
              <span>24:00</span>
            </div>

            <section className="nx-pm-section">
              <h3>Who goes through what</h3>
              {filteredTrafficRoutes.length === 0 ? (
                <p className="nx-pm-sm">Nobody today.</p>
              ) : (
                filteredTrafficRoutes.slice(0, 12).map((route) => (
                  <button
                    key={route.key}
                    type="button"
                    className="nx-pm-ln"
                    disabled={!route.member}
                    onClick={() => {
                      if (route.member) actions.openAgentProfile(route.member);
                    }}
                  >
                    <span className="nx-pm-face-chip" data-size="md">
                      {route.member ? (
                        <Avatar m={route.member} snapshot={snapshot} />
                      ) : (
                        route.agentName.slice(0, 1).toUpperCase()
                      )}
                    </span>
                    <span className="nx-pm-ln-grow">
                      <span className="nx-pm-nm nx-pm-cut">
                        {route.agentName}
                      </span>
                      <span className="nx-pm-sm nx-pm-cut">
                        {route.accountLabel}
                      </span>
                    </span>
                    <span className="nx-pm-fa">{route.statusText}</span>
                  </button>
                ))
              )}
            </section>

            <section className="nx-pm-section">
              <h3>Rules</h3>
              {model.traffic.rules.length > 0 ? (
                model.traffic.rules.map((rule) => (
                  <p key={rule.id} className="nx-pm-sm">
                    {rule.title}
                    {rule.summary ? ` — ${rule.summary}` : ""}
                  </p>
                ))
              ) : (
                <p className="nx-pm-sm">
                  A session stays on the account it started with. Passwords and
                  keys are cut out before anything is written down; what is said
                  is never kept.
                </p>
              )}
            </section>
        </DetailSheet>
      ) : null}

      {/* Sign-in / Add Account — reuses the single bound AccountSignInDialog */}
      {signInTarget && signInHost ? (
        <AccountSignInDialog
          host={signInHost}
          target={signInTarget}
          onClose={actions.closeSheet}
          onSignedIn={() => {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
            }
          }}
        />
      ) : null}

      {/* Remove Account — reuses the existing RemoveAccount safe flow */}
      {sheet.kind === "remove" && sheetAccount && managerClient ? (
        <RemoveAccount
          account={sheetAccount.raw}
          accounts={model.accounts.map((a) => a.raw)}
          client={managerClient}
          nameOf={(agentId) =>
            snapshot.members.find((m) => m.agentId === agentId)?.name
          }
          onChanged={() => {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
            }
          }}
          onGone={() => {
            if (typeof window !== "undefined") {
              window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
            }
            actions.closeSheet();
          }}
          onClose={actions.closeSheet}
        />
      ) : null}

      {/* Floating status notice with Restart CTA when an agent was moved */}
      {notice ? (
        <div
          className="nx-pm-toast"
          data-tone={notice.tone}
          role={notice.tone === "error" ? "alert" : "status"}
          data-testid="providers-notice"
        >
          <span>{notice.text}</span>
          {notice.restartMember ? (
            <button
              type="button"
              className="nx-pm-btn"
              data-tone="key"
              data-size="sm"
              disabled={busyKey !== null}
              onClick={() => void actions.restartAgent(notice.restartMember!)}
            >
              Restart
            </button>
          ) : null}
          <button
            type="button"
            className="nx-pm-btn"
            data-tone="quiet"
            data-size="sm"
            data-icon-only="true"
            aria-label="Dismiss notice"
            onClick={actions.dismissNotice}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );
}
