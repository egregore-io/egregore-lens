/**
 * Settings > Nexus — Obsidian Deco surface.
 *
 * Purely presentational component wired to `useNexusSettings`.
 * Omits every capability Nexus does not yet expose (growing automatically
 * once `NexusSystemPort` capabilities turn true). While `pluginsList` is
 * false, Managed by Lens rows show only their purpose and "Managed by Lens"
 * with no version, running status, dot, or detail sheet. Sign-in mounts the
 * standalone `Wizard` dialog directly without redirecting to the old dashboard.
 */

import { WorkWord } from "@/ui/design/motion/WorkWord";
import { Picture } from "@/ui/theme-views/Picture";
import { BarFill } from "@/ui/design/motion/Rolls";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { DetailSheet } from "./DetailSheet";
import { PhoneSettingsHead } from "./PhoneNexusSettings";
import { useCallback, useEffect } from "react";
import {
  ChevronRight,
  KeyRound,
  LayoutGrid,
  Minus,
  Network,
  Plus,
  Puzzle,
  UserRound,
  Users,
} from "lucide-react";
import { useSettingsLook } from "@/ui/design/patterns/settingRows";
import { LineFigure, type LineSheet } from "@/ui/design/primitives/display/LineFigure";
import { HarnessMark } from "./components/HarnessMark";
import { Avatar } from "./components/NexusDirectory";
import { Wizard } from "./components/Wizard";
import { useNexusSnapshot } from "./hooks";
import {
  formatGbValue,
  type NexusPluginRowModel,
  type NexusSettingsTabId,
} from "./nexusSettingsModel";
import type { NexusUi } from "./runtime";
import { useNexusSettings } from "./useNexusSettings";
import { NEXUS_SETTINGS_PAGE_ID } from "./nexusSettingsCommands";
import { openSettingsLink } from "@/ui/features/app-pages/settings/settingsLinks";
import { NexusMark } from "./components/NexusNetwork";
import { describeLastArchiveRun } from "./recordsLogFormat.mjs";
import "./nexusSettingsDeco.css";

function HeroWave({ active }: { active: boolean }) {
  const draw = useCallback(
    ({ ctx, width: w, height: h, time: t, ink }: LineSheet) => {
      if (!active || w <= 10 || h <= 10) return;
      const x0 = w * 0.48;
      const x1 = w - (w < 680 ? 0 : 170);
      if (x1 <= x0 + 20) return;
      for (let l = 0; l < 11; l += 1) {
        const z = l / 10;
        ctx.beginPath();
        for (let x = x0; x <= x1; x += 2) {
          const env = Math.pow(Math.sin(Math.min(1, (x - x0) / (x1 - x0)) * Math.PI), 0.8);
          const y =
            h * 0.5 +
            h *
              0.36 *
              env *
              (1 - z * 0.8) *
              Math.sin(x * 0.0125 + z * 1.6 - t * 0.24) *
              (0.6 + 0.4 * Math.sin(x * 0.004 + 1 + t * 0.05));
          if (x === x0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.save();
        ctx.strokeStyle = ink;
        ctx.globalAlpha = 0.28 * (1 - z * 0.7);
        ctx.lineWidth = l === 0 ? 1.1 : 0.75;
        ctx.stroke();
        ctx.restore();
      }
    },
    [active],
  );
  if (!active) return null;
  return <Picture kind="peek" name="agent" className="nx-ns-hero-wave"><LineFigure draw={draw} className="nx-ns-hero-wave" /></Picture>;
}

function RamWave({
  historyValues,
  totalLabel,
}: {
  historyValues: readonly number[];
  totalLabel: string;
}) {
  const draw = useCallback(
    ({ ctx, width: w, height: h, time: t, ink }: LineSheet) => {
      if (w <= 10 || h <= 10) return;
      const mid = h / 2;
      const series =
        historyValues.length >= 2
          ? historyValues
          : [0.35, 0.42, 0.4, 0.48, 0.52, 0.5, 0.56];
      const peak = Math.max(1, ...series);
      const sampleAt = (x: number): number => {
        const f = (x / w) * (series.length - 1);
        const i = Math.floor(f);
        const a = series[i] ?? 0;
        const b = series[i + 1] ?? a;
        return Math.max(0.08, (a + (b - a) * (f - i)) / peak);
      };
      for (let l = 0; l < 9; l += 1) {
        const z = l / 8;
        ctx.beginPath();
        for (let x = 0; x <= w; x += 1.5) {
          const y =
            mid +
            (mid - 3) *
              sampleAt(x) *
              (1 - z * 0.84) *
              Math.sin(x * 0.11 + z * 1.5 - t * 0.35);
          if (x === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.save();
        ctx.strokeStyle = ink;
        ctx.globalAlpha = 0.75 * (1 - z * 0.72);
        ctx.lineWidth = l === 0 ? 1.15 : 0.75;
        ctx.stroke();
        ctx.restore();
      }
    },
    [historyValues],
  );
  return (
    <LineFigure
      draw={draw}
      className="nx-ns-ram-wave"
      label={`RAM in use since yesterday, now ${totalLabel}`}
    />
  );
}

function PluginIcon({ kind }: { kind: NexusPluginRowModel["icon"] }) {
  if (kind === "key") return <KeyRound size={16} aria-hidden="true" />;
  if (kind === "user") return <UserRound size={16} aria-hidden="true" />;
  if (kind === "layout") return <LayoutGrid size={16} aria-hidden="true" />;
  return <Puzzle size={16} aria-hidden="true" />;
}

export interface NexusSettingsDecoProps {
  ui: NexusUi;
  tab?: NexusSettingsTabId;
  onTabChange?: (tab: NexusSettingsTabId) => void;
}

export function NexusSettingsDeco({
  ui,
  tab,
  onTabChange,
}: NexusSettingsDecoProps) {
  const look = useSettingsLook();
  const snapshot = useNexusSnapshot(ui.store);
  const { state, actions } = useNexusSettings(ui, { tab, onTabChange });
  const { model } = state;
  const phone = usePhoneLayout();

  // Claim the full settings column so SettingsPage does not render a duplicate header/tabs.
  useEffect(() => {
    look?.onInner?.(true);
    return () => look?.onInner?.(false);
  }, [look]);

  // Ensure active tab stays valid when Records is omitted
  const activeTab: NexusSettingsTabId = model.visibleTabs.some(
    (t) => t.id === state.tab,
  )
    ? state.tab
    : "general";

  // Escape closes open detail sheets (honoring defaultPrevented)
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (state.selectedPlugin) {
        actions.openPlugin(null);
      } else if (state.undeliveredOpen) {
        actions.setUndeliveredOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [state.selectedPlugin, state.undeliveredOpen, actions]);

  const { general, ram, connection, plugins, records } = model;

  return (
    <div className="nx-ns-shell" data-testid="nexus-settings-deco">
      <div className="nx-ns-pane">
        {phone ? <PhoneSettingsHead title="Nexus" line="This computer’s Nexus, and what holds for every agent."
          sections={{ value: activeTab, onChange: (id) => actions.setTab(id as NexusSettingsTabId), choices: model.visibleTabs.map(({ id, label }) => ({
            id, label, mark: model.tabAttention[id] && <span className="nx-ns-dot" aria-label="Needs attention" />,
          })) }} /> : <>
        <nav className="nx-ns-subnav" aria-label="Nexus settings navigation">
          <button type="button" aria-current="page">
            Nexus
          </button>
          <button type="button" onClick={actions.openProviderManagement}>
            Provider Management
          </button>
          <button type="button" onClick={actions.openMachinesAndDevices}>
            Machines and Devices
          </button>
        </nav>

        <header className="nx-ns-head">
          <h1>Nexus</h1>
          <p>This computer’s Nexus, and what holds for every agent.</p>
        </header>

        <div className="nx-ns-tabs" role="tablist" aria-label="Nexus settings sections">
          {model.visibleTabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              className="nx-ns-tab"
              aria-selected={activeTab === item.id}
              onClick={() => actions.setTab(item.id)}
            >
              <span>{item.label}</span>
              {model.tabAttention[item.id] ? (
                <span className="nx-ns-dot" aria-label="Needs attention" />
              ) : null}
            </button>
          ))}
        </div></>}

        {activeTab === "general" ? (
          <div data-testid="nexus-settings-general">
            <section
              className="nx-ns-hero"
              data-running={general.running ? "true" : "false"}
            >
              <HeroWave active={general.running} />
              <span className="nx-ns-logo" aria-hidden="true">
                <NexusMark />
              </span>
              <div>
                <h2>{general.headline}</h2>
                <p>{general.summaryLine}</p>
              </div>
              {general.daemonControlSupported ? (
                <div className="nx-ns-go">
                  {general.running ? (
                    <>
                      <button
                        type="button"
                        className="nx-ns-btn"
                        disabled={Boolean(state.busyDaemon)}
                        onClick={() => void actions.restartDaemon()}
                      >
                        {state.busyDaemon ? state.busyDaemon : "Restart"}
                      </button>
                      <button
                        type="button"
                        className="nx-ns-btn"
                        disabled={Boolean(state.busyDaemon)}
                        onClick={() => void actions.stopDaemon()}
                      >
                        Stop
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="nx-ns-btn"
                      data-tone="key"
                      disabled={Boolean(state.busyDaemon)}
                      onClick={() => void actions.startDaemon()}
                    >
                      {state.busyDaemon ? state.busyDaemon : "Start Nexus"}
                    </button>
                  )}
                </div>
              ) : !state.writeAuthenticated ? (
                <div className="nx-ns-go">
                  <button
                    type="button"
                    className="nx-ns-btn"
                    data-tone="key"
                    onClick={actions.openSignIn}
                  >
                    Sign in
                  </button>
                </div>
              ) : null}
            </section>

            {state.ownerNotice && (
              <div className="nx-ns-notice" role="status">
                {state.ownerNotice}
              </div>
            )}
            {state.generalNotice ? (
              <div
                className="nx-ns-notice"
                data-tone={state.generalNotice.tone}
                role={state.generalNotice.tone === "error" ? "alert" : "status"}
              >
                {state.generalNotice.text}
              </div>
            ) : null}

            <section className="nx-ns-section">
              <h3>What belongs to Nexus</h3>
              <button
                type="button"
                className="nx-ns-row"
                onClick={actions.openAgents}
              >
                <span className="nx-ns-ic">
                  <Users size={16} aria-hidden="true" />
                </span>
                <span className="nx-ns-grow">
                  <span className="nx-ns-nm">Agents</span>
                  <span className="nx-ns-sm">
                    {general.localAgentCount}{" "}
                    {general.localAgentCount === 1 ? "agent" : "agents"} on this
                    computer, {general.workingAgentCount} at work
                  </span>
                </span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>

              <button
                type="button"
                className="nx-ns-row"
                onClick={actions.openProviderManagement}
              >
                <span className="nx-ns-ic">
                  <KeyRound size={16} aria-hidden="true" />
                </span>
                <span className="nx-ns-grow">
                  <span className="nx-ns-nm">Provider Management</span>
                  <span className="nx-ns-sm">
                    Accounts, allowances, and which agent runs on each
                  </span>
                </span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>

              <button
                type="button"
                className="nx-ns-row"
                onClick={actions.openMachinesAndDevices}
              >
                <span className="nx-ns-ic">
                  <Network size={16} aria-hidden="true" />
                </span>
                <span className="nx-ns-grow">
                  <span className="nx-ns-nm">Machines and Devices</span>
                  <span className="nx-ns-sm">
                    Phones, browsers, remote access, and linked computers
                  </span>
                </span>
                <ChevronRight size={15} aria-hidden="true" />
              </button>
            </section>

            {general.checkupSupported || general.undeliveredSupported ? (
              <section className="nx-ns-section">
                <h3>Is everything all right</h3>
                {general.checkupSupported ? (
                  <>
                    <div className="nx-ns-row">
                      <span className="nx-ns-grow">
                        <span className="nx-ns-nm">Check-up</span>
                        <span className="nx-ns-sm">
                          {general.checkupCheckedAt === null
                            ? "Looks at Nexus, the harnesses, and the plugins on this computer."
                            : general.checkupFindings.length === 0
                              ? "Everything looks good."
                              : general.checkupFindings.length === 1
                                ? "1 item needs a look."
                                : `${general.checkupFindings.length} items need a look.`}
                        </span>
                      </span>
                      <button
                        type="button"
                        className="nx-ns-btn"
                        disabled={state.runningCheckup}
                        onClick={() => void actions.runCheckup()}
                      >
                        {state.runningCheckup ? "Checking…" : "Check now"}
                      </button>
                    </div>
                    {general.checkupFindings.map((finding) => (
                      <div
                        key={finding.id}
                        className="nx-ns-row nx-ns-finding"
                        data-testid="nexus-checkup-finding"
                      >
                        <span className="nx-ns-grow">
                          <span className="nx-ns-nm">{finding.title}</span>
                          {finding.detail ? (
                            <span className="nx-ns-sm" data-tone="warn">
                              {finding.detail}
                            </span>
                          ) : null}
                        </span>
                        {finding.actionLabel && finding.actionTarget ? (
                          <button
                            type="button"
                            className="nx-ns-btn"
                            onClick={() => {
                              const target = finding.actionTarget;
                              if (!target) return;
                              if (target.kind === "providers") {
                                actions.openProviderManagement();
                              } else if (target.kind === "harness") {
                                actions.openHarness(target.harness);
                              } else if (target.kind === "connection") {
                                actions.setTab("connection");
                              }
                            }}
                          >
                            {finding.actionLabel}
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </>
                ) : null}

                {general.undeliveredSupported ? (
                  <div
                    className="nx-ns-row"
                    data-testid="nexus-settings-undelivered-row"
                  >
                    <span className="nx-ns-grow">
                      <span className="nx-ns-nm">Could not be delivered</span>
                      <span
                        className="nx-ns-sm"
                        data-tone={
                          general.undelivered.length > 0 ? "warn" : undefined
                        }
                      >
                        {general.undelivered.length === 0
                          ? "Nothing waits. Every message has arrived."
                          : general.undelivered.length === 1
                            ? "1 message could not be delivered."
                            : `${general.undelivered.length} messages could not be delivered.`}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="nx-ns-btn"
                      onClick={() => actions.setUndeliveredOpen(true)}
                    >
                      {general.undelivered.length > 0
                        ? `See ${general.undelivered.length}`
                        : "See them"}
                    </button>
                  </div>
                ) : null}
              </section>
            ) : null}

            <section className="nx-ns-section" data-testid="nexus-settings-more">
              <h3>More in Nexus</h3>
              {[
                { id: "mcp-access", label: "MCP access", desc: "Global switches, overrides, and audit history" },
                { id: "sessions", label: "Sessions", desc: "Active and ended sessions on this Gateway" },
                { id: "activity", label: "Agent activity", desc: "Delegated tasks running now" },
                { id: "archived-threads", label: "Archived threads", desc: "Threads hidden from the rail" },
                { id: "voice", label: "Voice", desc: "Dictation, read-aloud, and voice models" },
                { id: "memory-limits", label: "Antigravity & agent memory limits", desc: "Antigravity cap, garbage collection, and full agent restart list" },
                { id: "secrets", label: "Secrets", desc: "Vault references without showing values" },
                { id: "opencode-keys", label: "OpenCode keys", desc: "Saved provider keys for OpenCode" },
              ].map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="nx-ns-row"
                  onClick={() =>
                    openSettingsLink({
                      pageId: NEXUS_SETTINGS_PAGE_ID,
                      section: item.id,
                    })
                  }
                >
                  <span className="nx-ns-grow">
                    <span className="nx-ns-nm">{item.label}</span>
                    <span className="nx-ns-sm">{item.desc}</span>
                  </span>
                  <ChevronRight size={15} aria-hidden="true" />
                </button>
              ))}
            </section>
          </div>
        ) : null}

        {activeTab === "ram" ? (
          <div data-testid="nexus-settings-ram">
            {ram.loading && !ram.available ? (
              <div aria-busy="true" data-testid="nexus-settings-ram-loading">
                <div className="nx-ns-skel" />
                <div className="nx-ns-skel" />
                <div className="nx-ns-skel" />
              </div>
            ) : (
              <>
                <div className="nx-ns-ram-top">
                  <div>
                    <h2>{ram.totalGbLabel}</h2>
                    <p>{ram.summarySentence}</p>
                  </div>
                  <div>
                    <RamWave
                      historyValues={ram.historyValues}
                      totalLabel={ram.totalGbLabel}
                    />
                    <p className="nx-ns-ends">
                      <span>Yesterday</span>
                      <span>Now</span>
                    </p>
                  </div>
                </div>

                {ram.limitsAvailable ? (
                  <section className="nx-ns-section">
                    <h3>Limits for every agent</h3>
                    <p className="nx-ns-section-note">
                      A harness or an agent with its own limits keeps them.
                    </p>

                    <div className="nx-ns-row">
                      <span className="nx-ns-grow">
                        <span className="nx-ns-nm">Slow down at</span>
                        <span className="nx-ns-sm">
                          The agent keeps working, only slower.
                        </span>
                      </span>
                      <span className="nx-ns-num">
                        <button
                          type="button"
                          className="nx-ns-btn"
                          data-icon-only="true"
                          aria-label="Slow down at: less"
                          disabled={state.savingLimits}
                          onClick={() => actions.stepLimit(0, -0.5)}
                        >
                          <Minus size={13} aria-hidden="true" />
                        </button>
                        <b>{formatGbValue(ram.draftHighGb)}</b>
                        <button
                          type="button"
                          className="nx-ns-btn"
                          data-icon-only="true"
                          aria-label="Slow down at: more"
                          disabled={state.savingLimits}
                          onClick={() => actions.stepLimit(0, 0.5)}
                        >
                          <Plus size={13} aria-hidden="true" />
                        </button>
                      </span>
                    </div>

                    <div className="nx-ns-row">
                      <span className="nx-ns-grow">
                        <span className="nx-ns-nm">Stop at</span>
                        <span className="nx-ns-sm">
                          The agent stops, and starts again in the same chat.
                        </span>
                      </span>
                      <span className="nx-ns-num">
                        <button
                          type="button"
                          className="nx-ns-btn"
                          data-icon-only="true"
                          aria-label="Stop at: less"
                          disabled={state.savingLimits}
                          onClick={() => actions.stepLimit(1, -0.5)}
                        >
                          <Minus size={13} aria-hidden="true" />
                        </button>
                        <b>{formatGbValue(ram.draftMaxGb)}</b>
                        <button
                          type="button"
                          className="nx-ns-btn"
                          data-icon-only="true"
                          aria-label="Stop at: more"
                          disabled={state.savingLimits}
                          onClick={() => actions.stepLimit(1, 0.5)}
                        >
                          <Plus size={13} aria-hidden="true" />
                        </button>
                      </span>
                    </div>

                    {ram.limitsError ? (
                      <div className="nx-ns-notice" data-tone="error" role="alert">
                        {ram.limitsError}
                      </div>
                    ) : null}

                    {ram.limitsDirty ? (
                      <div className="nx-ns-savebar">
                        <span>Counts when an agent starts again.</span>
                        <button
                          type="button"
                          className="nx-ns-btn"
                          data-tone="quiet"
                          disabled={state.savingLimits}
                          onClick={actions.undoLimits}
                        >
                          Undo
                        </button>
                        <button
                          type="button"
                          className="nx-ns-btn"
                          data-tone="key"
                          disabled={state.savingLimits || Boolean(ram.limitsError)}
                          onClick={() => void actions.saveLimits()}
                        >
                          <WorkWord busy={state.savingLimits} failed={state.ramNotice?.tone === "error"} words={["Save", "Saving…", "Saved"]} />
                        </button>
                      </div>
                    ) : null}

                    {state.ramNotice ? (
                      <div
                        className="nx-ns-notice"
                        data-tone={state.ramNotice.tone}
                        role={state.ramNotice.tone === "error" ? "alert" : "status"}
                      >
                        {state.ramNotice.text}
                      </div>
                    ) : null}
                  </section>
                ) : null}

                {ram.overrides.length > 0 ? (
                  <section className="nx-ns-section">
                    <h3>With their own limits</h3>
                    {ram.overrides.map((item) => (
                      <button
                        key={`${item.kind}-${item.id}`}
                        type="button"
                        className="nx-ns-row"
                        onClick={() => {
                          if (item.kind === "harness" && item.harnessKind) {
                            actions.openHarness(item.harnessKind);
                          } else if (item.member) {
                            actions.openAgentRam(item.member);
                          }
                        }}
                      >
                        {item.kind === "harness" && item.harnessKind ? (
                          <span className="nx-ns-ic">
                            <HarnessMark harness={item.harnessKind} />
                          </span>
                        ) : item.member ? (
                          <span className="nx-ns-face-chip">
                            <Avatar m={item.member} snapshot={snapshot} />
                          </span>
                        ) : null}
                        <span className="nx-ns-grow">
                          <span className="nx-ns-nm">{item.label}</span>
                          <span className="nx-ns-sm">{item.limitsText}</span>
                        </span>
                        <ChevronRight size={15} aria-hidden="true" />
                      </button>
                    ))}
                  </section>
                ) : null}

                {ram.topConsumers.length > 0 ? (
                  <section className="nx-ns-section">
                    <h3>Who uses most</h3>
                    {ram.topConsumers.map((row) => (
                      <button
                        key={row.agentId}
                        type="button"
                        className="nx-ns-row"
                        disabled={!row.member}
                        onClick={() => {
                          if (row.member) actions.openAgentRam(row.member);
                        }}
                      >
                        <span className="nx-ns-face-chip">
                          {row.member ? (
                            <Avatar m={row.member} snapshot={snapshot} />
                          ) : (
                            row.name.slice(0, 1).toUpperCase()
                          )}
                        </span>
                        <span className="nx-ns-grow">
                          <span className="nx-ns-nm">{row.name}</span>
                        </span>
                        <span className="nx-ns-bar" aria-hidden="true">
                          <BarFill percent={row.barPercent} />
                        </span>
                        <b className="nx-ns-gb">{row.gbLabel}</b>
                      </button>
                    ))}
                    <button
                      type="button"
                      className="nx-ns-btn nx-ns-all-btn"
                      data-tone="quiet"
                      onClick={actions.openAgents}
                    >
                      All agents
                    </button>
                  </section>
                ) : null}
              </>
            )}
          </div>
        ) : null}

        {activeTab === "connection" ? (
          <div data-testid="nexus-settings-connection">
            <section className="nx-ns-section">
              <h3>How Lens finds Nexus</h3>
              <div className="nx-ns-row">
                <span className="nx-ns-grow">
                  <span className="nx-ns-nm">Find Nexus</span>
                  <span className="nx-ns-sm">
                    {connection.mode === "custom"
                      ? "Lens uses the address you give."
                      : "Lens finds it by itself."}
                  </span>
                </span>
                <span className="nx-ns-seg" role="group" aria-label="Find Nexus">
                  <button
                    type="button"
                    aria-pressed={connection.mode === "auto"}
                    onClick={() => actions.setConnectionMode("auto")}
                  >
                    Automatic
                  </button>
                  <button
                    type="button"
                    aria-pressed={connection.mode === "custom"}
                    onClick={() => actions.setConnectionMode("custom")}
                  >
                    Own address
                  </button>
                </span>
              </div>

              {connection.mode === "custom" ? (
                <div className="nx-ns-row">
                  <label className="nx-ns-nm nx-ns-grow" htmlFor="nx-ns-gateway-addr">
                    Address
                  </label>
                  <input
                    id="nx-ns-gateway-addr"
                    type="text"
                    className="nx-ns-input"
                    placeholder="http://127.0.0.1:4100"
                    value={connection.draftAddress}
                    onChange={(e) => actions.setAddressDraft(e.currentTarget.value)}
                  />
                </div>
              ) : (
                <div className="nx-ns-row">
                  <span className="nx-ns-grow">
                    <span className="nx-ns-nm">Address</span>
                    <span className="nx-ns-sm">
                      {connection.currentAddress || "Automatic discovery"}
                    </span>
                  </span>
                </div>
              )}

              <div className="nx-ns-row">
                <span className="nx-ns-grow">
                  <span className="nx-ns-nm">Test the connection</span>
                  <span className="nx-ns-sm" data-tone={connection.probeTone}>
                    {connection.probeText}
                  </span>
                </span>
                <button
                  type="button"
                  className="nx-ns-btn"
                  disabled={!connection.canTest || connection.testing}
                  onClick={() => void actions.testConnection()}
                >
                  {connection.testing ? "Testing…" : "Test"}
                </button>
              </div>

              {connection.dirty ? (
                <div className="nx-ns-savebar">
                  <span>Lens tries the address before it uses it.</span>
                  <button
                    type="button"
                    className="nx-ns-btn"
                    data-tone="quiet"
                    disabled={state.savingConnection}
                    onClick={actions.undoConnection}
                  >
                    Undo
                  </button>
                  <button
                    type="button"
                    className="nx-ns-btn"
                    data-tone="key"
                    disabled={!connection.canSave || state.savingConnection}
                    onClick={() => void actions.saveConnection()}
                  >
                    <WorkWord busy={state.savingConnection} failed={state.connectionNotice?.tone === "error"} words={["Save", "Saving…", "Saved"]} />
                  </button>
                </div>
              ) : null}

              {state.connectionNotice ? (
                <div
                  className="nx-ns-notice"
                  data-tone={state.connectionNotice.tone}
                  role={state.connectionNotice.tone === "error" ? "alert" : "status"}
                >
                  {state.connectionNotice.text}
                </div>
              ) : null}
            </section>

            <section className="nx-ns-section">
              <h3>Access</h3>
              <div className="nx-ns-row">
                <span className="nx-ns-grow">
                  <span className="nx-ns-nm">Sign in again</span>
                  <span className="nx-ns-sm">
                    If Lens cannot send messages to Nexus.
                  </span>
                </span>
                <button
                  type="button"
                  className="nx-ns-btn"
                  onClick={actions.openSignIn}
                >
                  Sign in
                </button>
              </div>
            </section>

            <p className="nx-ns-link-line">
              This computer, your phones and other computers are under{" "}
              <button
                type="button"
                className="nx-ns-link"
                onClick={actions.openMachinesAndDevices}
              >
                Machines and Devices
              </button>
              .
            </p>
          </div>
        ) : null}

        {activeTab === "plugins" ? (
          <div data-testid="nexus-settings-plugins">
            <section className="nx-ns-section">
              <h3>Managed by Lens</h3>
              {plugins.managedByLens.map((plugin) =>
                plugins.liveInventorySupported ? (
                  <button
                    key={plugin.id}
                    type="button"
                    className="nx-ns-row"
                    onClick={() => actions.openPlugin(plugin.id)}
                  >
                    <span className="nx-ns-ic">
                      <PluginIcon kind={plugin.icon} />
                    </span>
                    <span className="nx-ns-grow">
                      <span className="nx-ns-nm">
                        {plugin.name}
                        {plugin.version ? <small>{plugin.version}</small> : null}
                      </span>
                      <span
                        className="nx-ns-sm"
                        data-tone={plugin.error ? "warn" : undefined}
                      >
                        {plugin.error || plugin.description}
                      </span>
                    </span>
                    <span
                      className="nx-ns-state"
                      data-dot={plugin.running ? "good" : "warn"}
                    >
                      {plugin.stateLabel}
                    </span>
                  </button>
                ) : (
                  <div key={plugin.id} className="nx-ns-row">
                    <span className="nx-ns-ic">
                      <PluginIcon kind={plugin.icon} />
                    </span>
                    <span className="nx-ns-grow">
                      <span className="nx-ns-nm">{plugin.name}</span>
                      <span className="nx-ns-sm">{plugin.description}</span>
                    </span>
                    <span className="nx-ns-state">Managed by Lens</span>
                  </div>
                ),
              )}
            </section>

            {plugins.liveInventorySupported && plugins.others.length > 0 ? (
              <section className="nx-ns-section">
                <h3>Others</h3>
                {plugins.others.map((plugin) => (
                  <button
                    key={plugin.id}
                    type="button"
                    className="nx-ns-row"
                    onClick={() => actions.openPlugin(plugin.id)}
                  >
                    <span className="nx-ns-ic">
                      <PluginIcon kind={plugin.icon} />
                    </span>
                    <span className="nx-ns-grow">
                      <span className="nx-ns-nm">
                        {plugin.name}
                        {plugin.version ? <small>{plugin.version}</small> : null}
                      </span>
                      <span
                        className="nx-ns-sm"
                        data-tone={plugin.error ? "warn" : undefined}
                      >
                        {plugin.error || plugin.description}
                      </span>
                    </span>
                    <span
                      className="nx-ns-state"
                      data-dot={plugin.running ? "good" : "warn"}
                    >
                      {plugin.stateLabel}
                    </span>
                  </button>
                ))}
              </section>
            ) : null}

            <p className="nx-ns-link-line">
              Lens’s own plugins live under{" "}
              <button
                type="button"
                className="nx-ns-link"
                onClick={actions.openLensPlugins}
              >
                Plugins
              </button>
              .
            </p>
          </div>
        ) : null}

        {activeTab === "records" ? (
          <div data-testid="nexus-settings-records">
            {state.recordsNotice ? (
              <div
                className="nx-ns-notice"
                data-tone={state.recordsNotice.tone}
                role={state.recordsNotice.tone === "error" ? "alert" : "status"}
              >
                {state.recordsNotice.text}
              </div>
            ) : state.logSettingsStatus === "error" && state.logSettingsError ? (
              <div className="nx-ns-notice" data-tone="error" role="alert">
                {state.logSettingsError}
              </div>
            ) : null}

            {(() => {
              const logData =
                state.logSettingsStatus === "ready" ? state.logSettings : null;
              const mode = logData?.mode ?? null;
              const archive = logData?.archive ?? null;
              const lastRun = archive?.lastRun ?? null;
              const lastDesc = describeLastArchiveRun(
                lastRun,
                archive?.lastOkAtMs ?? null,
              );
              const failed = lastDesc.failed;
              const neverArchived = lastRun === null;
              const gib = 1024 * 1024 * 1024;
              const logsDbBytes = archive?.logsDbBytes;
              const currentBytes = archive?.currentBytes;
              const hasRoomSizes =
                typeof logsDbBytes === "number" &&
                typeof currentBytes === "number";
              const logBytes = hasRoomSizes ? logsDbBytes : 0;
              const archiveBytes = hasRoomSizes ? currentBytes : 0;
              const logGb = logBytes / gib;
              const archiveGb = archiveBytes / gib;
              const totalGb = logGb + archiveGb;
              const roomGb = archive
                ? Math.max(1, Math.round(archive.maxSizeBytes / gib))
                : null;
              const fmtGb = (n: number) =>
                n < 1
                  ? `${Math.round(n * 1000)} MB`
                  : `${Number(n.toFixed(1))} GB`;
              const barDenom = Math.max(totalGb, 0.001);
              const levelHint =
                mode === "errors"
                  ? "Crashes, lost data, failed deliveries and refused security checks."
                  : mode === "everything"
                    ? "Every step of Nexus and Lens. Good for finding a fault, and takes much more room."
                    : state.logSettingsStatus === "error"
                      ? "Could not read the log setting from Nexus."
                      : "Reading from Nexus…";
              const warningsMatch = records.logSubtitle.match(
                /(No warnings today\.|\d+ warnings? today\.)/,
              );
              const todayLine = warningsMatch ? warningsMatch[1] : "";
              const lastText = lastDesc.text;
              const whenText = lastDesc.value;
              const trendText = neverArchived
                ? "Tonight everything older than 3 days is compressed."
                : mode === "errors"
                  ? "The log stays small with errors only."
                  : "The log holds the last 3 days, the archive the days before.";

              return (
                <>
                  <section className="nx-ns-section">
                    <h3>What Nexus and Lens write down</h3>
                    <div className="nx-ns-row">
                      <span className="nx-ns-grow">
                        <span className="nx-ns-nm">What is logged</span>
                        <span className="nx-ns-sm">{levelHint}</span>
                      </span>
                      <span
                        className="nx-ns-seg"
                        role="group"
                        aria-label="What is logged"
                      >
                        <button
                          type="button"
                          aria-pressed={mode === "errors"}
                          disabled={
                            state.logSettingsStatus !== "ready" ||
                            state.savingLogSettings
                          }
                          onClick={() => void actions.setLogMode("errors")}
                        >
                          Errors only
                        </button>
                        <button
                          type="button"
                          aria-pressed={mode === "everything"}
                          disabled={
                            state.logSettingsStatus !== "ready" ||
                            state.savingLogSettings
                          }
                          onClick={() => void actions.setLogMode("everything")}
                        >
                          Everything
                        </button>
                      </span>
                    </div>
                    {records.logsSupported ? (
                      <button
                        type="button"
                        className="nx-ns-row"
                        onClick={() => void actions.openLog()}
                      >
                        <span className="nx-ns-grow">
                          <span className="nx-ns-nm">Open the log</span>
                          <span className="nx-ns-sm">
                            What Nexus, its plugins and Lens did, with search.
                            {todayLine ? ` ${todayLine}` : ""}
                          </span>
                        </span>
                        <ChevronRight size={15} aria-hidden="true" />
                      </button>
                    ) : null}
                  </section>

                  {archive ? (
                    <>
                      <section className="nx-ns-section">
                        <h3>Archive</h3>
                        <div className="nx-ns-row">
                          <span className="nx-ns-grow">
                            <span className="nx-ns-nm">Archive every night</span>
                            <span className="nx-ns-sm">
                              {archive.enabled
                                ? "Entries older than 3 days go into one compressed file for each day."
                                : "Entries are deleted after 3 days, warnings and errors after 30."}
                            </span>
                          </span>
                          <button
                            type="button"
                            role="switch"
                            className="nx-ns-btn log-onoff"
                            aria-label="Archive every night"
                            aria-checked={archive.enabled}
                            disabled={state.savingLogSettings}
                            onClick={() =>
                              void actions.setArchiveEnabled(!archive.enabled)
                            }
                          >
                            {archive.enabled ? "On" : "Off"}
                          </button>
                        </div>

                        {archive.enabled ? (
                          <>
                            <div className="nx-ns-row">
                              <span className="nx-ns-grow">
                                <span className="nx-ns-nm">Last archived</span>
                                {lastText ? (
                                  <span
                                    className="nx-ns-sm"
                                    data-tone={failed ? "warn" : undefined}
                                  >
                                    {lastText}
                                  </span>
                                ) : null}
                              </span>
                              {whenText ? (
                                <span className="nx-ns-val">{whenText}</span>
                              ) : null}
                              {failed && logData?.archiveRunSupported ? (
                                <button
                                  type="button"
                                  className="nx-ns-btn"
                                  disabled={state.savingLogSettings}
                                  onClick={() => void actions.retryLogArchive()}
                                >
                                  Try again
                                </button>
                              ) : null}
                            </div>

                            <div className="nx-ns-row">
                              <span className="nx-ns-grow">
                                <span className="nx-ns-nm">
                                  Keep archives for
                                </span>
                                <span className="nx-ns-sm">
                                  Older ones are deleted.
                                </span>
                              </span>
                              <span className="nx-ns-num">
                                <button
                                  type="button"
                                  className="nx-ns-btn"
                                  data-icon-only="true"
                                  aria-label="Keep archives for: less"
                                  disabled={
                                    state.savingLogSettings ||
                                    archive.retentionDays <= 5
                                  }
                                  onClick={() =>
                                    void actions.stepArchiveDays(-5)
                                  }
                                >
                                  <Minus size={14} aria-hidden="true" />
                                </button>
                                <b>{archive.retentionDays} days</b>
                                <button
                                  type="button"
                                  className="nx-ns-btn"
                                  data-icon-only="true"
                                  aria-label="Keep archives for: more"
                                  disabled={
                                    state.savingLogSettings ||
                                    archive.retentionDays >= 365
                                  }
                                  onClick={() =>
                                    void actions.stepArchiveDays(5)
                                  }
                                >
                                  <Plus size={14} aria-hidden="true" />
                                </button>
                              </span>
                            </div>

                            <div className="nx-ns-row">
                              <span className="nx-ns-grow">
                                <span className="nx-ns-nm">
                                  Most room for archives
                                </span>
                                <span className="nx-ns-sm">
                                  When it is full, the oldest is deleted first.
                                </span>
                              </span>
                              <span className="nx-ns-num">
                                <button
                                  type="button"
                                  className="nx-ns-btn"
                                  data-icon-only="true"
                                  aria-label="Most room for archives: less"
                                  disabled={
                                    state.savingLogSettings ||
                                    (roomGb !== null && roomGb <= 1)
                                  }
                                  onClick={() =>
                                    void actions.stepArchiveRoomGb(-1)
                                  }
                                >
                                  <Minus size={14} aria-hidden="true" />
                                </button>
                                <b>{roomGb} GB</b>
                                <button
                                  type="button"
                                  className="nx-ns-btn"
                                  data-icon-only="true"
                                  aria-label="Most room for archives: more"
                                  disabled={
                                    state.savingLogSettings ||
                                    (roomGb !== null && roomGb >= 50)
                                  }
                                  onClick={() =>
                                    void actions.stepArchiveRoomGb(1)
                                  }
                                >
                                  <Plus size={14} aria-hidden="true" />
                                </button>
                              </span>
                            </div>
                          </>
                        ) : null}
                      </section>

                      {hasRoomSizes ? (
                        <section className="nx-ns-section">
                          <h3>Room on this computer</h3>
                          <div className="nx-ns-row nx-ns-row-stack">
                            <div className="nx-ns-row-top">
                              <span className="nx-ns-grow">
                                <span className="nx-ns-nm">
                                  {fmtGb(totalGb)}
                                  {archiveBytes > 0 ? "" : " for the log"}
                                </span>
                                <span className="nx-ns-sm">{trendText}</span>
                              </span>
                            </div>
                            {archiveBytes > 0 ? (
                              <>
                                <div className="log-room" aria-hidden="true">
                                  <i
                                    data-part="log"
                                    style={{
                                      width: `${(100 * logGb) / barDenom}%`,
                                    }}
                                  />
                                  <i
                                    data-part="archive"
                                    style={{
                                      width: `${(100 * archiveGb) / barDenom}%`,
                                    }}
                                  />
                                </div>
                                <p className="log-legend">
                                  <span data-part="log">
                                    Log <b>{fmtGb(logGb)}</b>
                                  </span>
                                  <span data-part="archive">
                                    Archive{" "}
                                    <b>
                                      {`${fmtGb(archiveGb)} of ${roomGb} GB`}
                                    </b>
                                  </span>
                                </p>
                              </>
                            ) : null}
                          </div>
                        </section>
                      ) : null}
                    </>
                  ) : null}
                </>
              );
            })()}

            {records.recordingsFolderSupported ||
            records.rebuildSearchIndexSupported ? (
              <section className="nx-ns-section">
                <h3>Chats of your agents</h3>
                {records.recordingsFolderSupported ? (
                  <div
                    className="nx-ns-row nx-ns-row-stack"
                    data-testid="nexus-settings-recordings-row"
                  >
                    <div className="nx-ns-row-top">
                      <span className="nx-ns-grow">
                        <span className="nx-ns-nm">Recordings</span>
                        <span className="nx-ns-sm">
                          What was said and done, so a chat can go on or be
                          found again.
                        </span>
                        {records.recordingsPath ? (
                          <span
                            className="nx-ns-path"
                            title={records.recordingsPath}
                          >
                            {records.recordingsPath}
                          </span>
                        ) : null}
                        {records.recordingsError ? (
                          <span className="nx-ns-sm" data-tone="error">
                            {records.recordingsError}
                          </span>
                        ) : null}
                      </span>
                      {records.recordingsSizeLabel ? (
                        <span className="nx-ns-val">
                          {records.recordingsSizeLabel}
                        </span>
                      ) : null}
                      <div className="nx-ns-go">
                        {records.recordingsPath && records.recordingsExists ? (
                          <button
                            type="button"
                            className="nx-ns-btn"
                            onClick={() => void actions.openRecordingsFolder()}
                          >
                            Open folder
                          </button>
                        ) : null}
                        {records.recordingsConfigured &&
                        !records.recordingsExists &&
                        !state.recordingRootEditing ? (
                          <button
                            type="button"
                            className="nx-ns-btn"
                            disabled={state.savingRecordingRoot}
                            onClick={() => void actions.resetRecordingRoot()}
                          >
                            Reset to default
                          </button>
                        ) : null}
                        {!state.recordingRootEditing ? (
                          <button
                            type="button"
                            className="nx-ns-btn"
                            onClick={actions.startEditRecordingRoot}
                          >
                            Change folder
                          </button>
                        ) : null}
                      </div>
                    </div>

                    {state.recordingRootEditing ? (
                      <div
                        className="nx-ns-inline-edit"
                        data-testid="nexus-recordings-editor"
                      >
                        <label
                          className="nx-ns-sm"
                          htmlFor="nx-ns-recording-root-input"
                        >
                          Recording folder in nexus.toml (takes effect when
                          Nexus starts again)
                        </label>
                        <input
                          id="nx-ns-recording-root-input"
                          type="text"
                          className="nx-ns-input"
                          value={state.recordingRootDraft}
                          disabled={state.savingRecordingRoot}
                          placeholder={
                            records.recordingsDefaultPath ??
                            "/path/to/recordings"
                          }
                          onChange={(e) =>
                            actions.setRecordingRootDraft(e.target.value)
                          }
                        />
                        <div className="nx-ns-go">
                          <button
                            type="button"
                            className="nx-ns-btn"
                            data-tone="key"
                            disabled={state.savingRecordingRoot}
                            onClick={() => void actions.saveRecordingRoot()}
                          >
                            <WorkWord busy={state.savingRecordingRoot} failed={state.recordsNotice?.tone === "error"} words={["Save", "Saving…", "Saved"]} />
                          </button>
                          {records.recordingsConfigured ? (
                            <button
                              type="button"
                              className="nx-ns-btn"
                              disabled={state.savingRecordingRoot}
                              onClick={() => void actions.resetRecordingRoot()}
                            >
                              Reset to default
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="nx-ns-btn"
                            data-tone="quiet"
                            disabled={state.savingRecordingRoot}
                            onClick={actions.cancelEditRecordingRoot}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {records.rebuildSearchIndexSupported ? (
                  <div className="nx-ns-row">
                    <span className="nx-ns-grow">
                      <span className="nx-ns-nm">Search in chats</span>
                      <span className="nx-ns-sm">
                        {records.searchIndexSizeLabel
                          ? `Index takes ${records.searchIndexSizeLabel}.`
                          : "Rebuild the local search index."}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="nx-ns-btn"
                      onClick={() => void actions.rebuildSearchIndex()}
                    >
                      Make it again
                    </button>
                  </div>
                ) : null}
              </section>
            ) : null}

            <p className="nx-ns-link-line">
              Nexus itself deletes no chat. To delete one, open it.
            </p>
          </div>
        ) : null}
      </div>

      {/* Plugin detail sheet — only when live inventory is supported */}
      {plugins.liveInventorySupported && state.selectedPlugin ? (
        <DetailSheet of="nx-ns" label={state.selectedPlugin.name} testid="nexus-settings-plugin-sheet" onClose={() => actions.openPlugin(null)}>
            <h2>{state.selectedPlugin.name}</h2>
            <p className="nx-ns-sm">
              {[
                state.selectedPlugin.version
                  ? `Version ${state.selectedPlugin.version}`
                  : null,
                state.selectedPlugin.managedByLens
                  ? "Managed by Lens"
                  : "Managed outside Lens",
              ]
                .filter(Boolean)
                .join(", ")}
            </p>
            <p className="nx-ns-sm">{state.selectedPlugin.description}</p>
            {state.selectedPlugin.error ? (
              <div className="nx-ns-notice" data-tone="error" role="status">
                {state.selectedPlugin.error}
              </div>
            ) : null}
            <section className="nx-ns-section">
              <h3>What it does in Nexus</h3>
              {state.selectedPlugin.capabilities.map((cap) => (
                <div key={cap} className="nx-ns-row">
                  <span>{cap}</span>
                </div>
              ))}
            </section>
        </DetailSheet>
      ) : null}

      {/* Undelivered messages side sheet */}
      {general.undeliveredSupported && state.undeliveredOpen ? (
        <DetailSheet of="nx-ns" label="Could not be delivered" testid="nexus-settings-undelivered-sheet" onClose={() => actions.setUndeliveredOpen(false)}>
            <h2>Could not be delivered</h2>
            {state.undeliveredNotice ? (
              <div
                className="nx-ns-notice"
                data-tone={state.undeliveredNotice.tone}
                role={
                  state.undeliveredNotice.tone === "error" ? "alert" : "status"
                }
              >
                {state.undeliveredNotice.text}
              </div>
            ) : null}
            {general.undelivered.length === 0 ? (
              <p className="nx-ns-sm">
                Nothing waits. Every message has arrived.
              </p>
            ) : (
              <>
                <p className="nx-ns-sm">
                  The one it was for could not receive it.
                </p>
                {general.undelivered.map((item) => {
                  const busy = state.busyUndeliveredId === item.id;
                  const when =
                    typeof item.at === "number"
                      ? new Date(item.at).toLocaleTimeString(undefined, {
                          hour: "2-digit",
                          minute: "2-digit",
                        })
                      : null;
                  return (
                    <div
                      key={item.id}
                      className="nx-ns-ud-item"
                      data-testid="nexus-undelivered-item"
                    >
                      <p className="nx-ns-ud-head">
                        <b>{item.from}</b> to <b>{item.to}</b>
                        {when ? <small>{when}</small> : null}
                      </p>
                      {item.body ? (
                        <p className="nx-ns-ud-body">{item.body}</p>
                      ) : null}
                      <p className="nx-ns-sm" data-tone="warn">
                        {item.reason}
                      </p>
                      {general.undeliveredActionsSupported ? (
                        <div className="nx-ns-go">
                          <button
                            type="button"
                            className="nx-ns-btn"
                            disabled={busy}
                            onClick={() => void actions.retryUndelivered(item.id)}
                          >
                            {busy ? "Working…" : "Requeue"}
                          </button>
                          <button
                            type="button"
                            className="nx-ns-btn"
                            data-tone="quiet"
                            disabled={busy}
                            onClick={() =>
                              void actions.dismissUndelivered(item.id)
                            }
                          >
                            Let it go
                          </button>
                        </div>
                      ) : null}
                    </div>
                  );
                })}
                {!general.undeliveredActionsSupported ? (
                  <p className="nx-ns-sm">
                    Requeueing or clearing undelivered messages on this computer
                    is not available on this Nexus version yet.
                  </p>
                ) : null}
              </>
            )}
        </DetailSheet>
      ) : null}

      {/* Standalone Sign-in dialog (no redirect to old dashboard) */}
      {state.signInOpen ? (
        <Wizard
          ui={ui}
          onDismiss={actions.closeSignIn}
          onSetUpPasskey={() => {
            actions.closeSignIn();
            actions.openMachinesAndDevices();
          }}
        />
      ) : null}
    </div>
  );
}
