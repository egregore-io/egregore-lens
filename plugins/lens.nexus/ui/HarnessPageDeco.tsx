/**
 * Obsidian Deco Harness page: one program in the same Portrait + Detail form
 * as the Agent page, with a bottom harness switcher strip, animated rosette &
 * activity/RAM waves via `LineFigure`, live RAM limits, real capability matrix,
 * accounts, and running agents.
 *
 * Strictly thin view over `useHarnessPage` (`state` + `commands`).
 */

import { Picture } from "@/ui/theme-views/Picture";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Archive,
  ArrowLeft,
  BookOpen,
  Cpu,
  FileCode2,
  Gauge,
  KeyRound,
  Minus,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import {
  Identicon,
  LineFigure,
  type LineSheet,
} from "@/ui/design/primitives";
import { ActivityGraph, PortraitWaves } from "./AgentPortraitFigures";
import { HarnessMark } from "./components/HarnessMark";
import { modelDisplayName } from "./modelDisplayName";
import {
  HARNESS_SECTION_GROUPS,
  type HarnessPageModel,
  type HarnessSectionId,
} from "./harnessPageModel";
import { useHarnessPage } from "./useHarnessPage";
import type { HarnessKind } from "./model";
import type { NexusUi } from "./runtime";
import "./harnessPageDeco.css";

export type HarnessPageDecoProps = Readonly<{
  ui: NexusUi;
  harness: HarnessKind;
  initialSection?: HarnessSectionId;
}>;

const HARNESS_DOC_FILES: Readonly<Partial<Record<HarnessKind, readonly { name: string; role: string }[]>>> = {
  claude: [
    { name: "CLAUDE.md", role: "What all agents read first" },
    { name: "settings.json", role: "Program settings" },
  ],
  codex: [
    { name: "AGENTS.md", role: "What all agents read first" },
    { name: "config.toml", role: "Program settings" },
  ],
  agy: [
    { name: "GEMINI.md", role: "What all agents read first" },
    { name: "settings.json", role: "Program settings" },
  ],
  opencode: [
    { name: "AGENTS.md", role: "What all agents read first" },
    { name: "opencode.jsonc", role: "Program settings" },
  ],
  hermes: [
    { name: "AGENTS.md", role: "What all agents read first" },
    { name: "config.yaml", role: "Program settings" },
  ],
};

const DEFAULT_DOC_FILES: readonly { name: string; role: string }[] = [
  { name: "AGENTS.md", role: "What all agents read first" },
];

function docFilesFor(harness: HarnessKind) {
  return HARNESS_DOC_FILES[harness] ?? DEFAULT_DOC_FILES;
}

function formatGb(gb: number): string {
  return `${gb.toFixed(1).replace(/\.0$/, "")} GB`;
}

function sectionIcon(id: HarnessSectionId) {
  switch (id) {
    case "start":
      return <Play aria-hidden="true" />;
    case "ask":
      return <ShieldCheck aria-hidden="true" />;
    case "read":
      return <BookOpen aria-hidden="true" />;
    case "bring":
      return <Sparkles aria-hidden="true" />;
    case "hooks":
      return <RefreshCw aria-hidden="true" />;
    case "ver":
      return <Archive aria-hidden="true" />;
    case "ram":
      return <Cpu aria-hidden="true" />;
    case "acc":
      return <KeyRound aria-hidden="true" />;
    case "files":
      return <FileCode2 aria-hidden="true" />;
    case "can":
      return <Gauge aria-hidden="true" />;
    case "agents":
      return <Users aria-hidden="true" />;
  }
}

function sectionSummary(id: HarnessSectionId, model: HarnessPageModel): string {
  switch (id) {
    case "start": {
      if (model.modelsSection.status === "loading") return "Loading…";
      if (model.modelsSection.status === "unavailable") return "Could not read";
      const chosen =
        model.modelsSection.defaultModelId ??
        model.modelsSection.suggestedModelId ??
        model.modelsSection.models[0]?.id ??
        null;
      const modelLabel = chosen ? modelDisplayName(chosen) : "Default model";
      const effort = model.modelsSection.defaultEffort;
      return effort ? `${modelLabel}, thinks ${effort.toLowerCase()}` : modelLabel;
    }
    case "ask":
      return `Set in ${model.name}`;
    case "read":
      return docFilesFor(model.harness)[0]?.name ?? "AGENTS.md";
    case "bring":
      return `Managed in ${model.name}`;
    case "hooks":
      return "4 from Nexus";
    case "ver":
      return model.versionLabel ?? (model.installed === false ? "Not installed" : "Installed");
    case "ram": {
      if (model.ram.status === "loading") return "Loading…";
      if (model.ram.status === "unavailable") return "Could not read";
      const used = model.ram.usedGb !== null ? formatGb(model.ram.usedGb) : "No reading";
      return `${used}, ${model.ram.hasOwnLimits ? "own limits" : "limits for everyone"}`;
    }
    case "acc": {
      if (model.accountsStatus === "loading") return "Loading…";
      if (model.accountsStatus === "unavailable") return "Could not read";
      if (model.accounts.length === 0) return "None";
      return model.accounts.map((acc) => acc.label).slice(0, 2).join(", ");
    }
    case "files":
      return docFilesFor(model.harness).map((f) => f.name).join(", ");
    case "can": {
      const fullCount = model.capabilities.filter(
        (cap) => cap.headedLevel === "supported" && cap.headlessLevel === "supported",
      ).length;
      if (fullCount > 0) {
        return `${fullCount} of ${model.capabilities.length} in full`;
      }
      const partialCount = model.capabilities.filter((cap) => cap.supported).length;
      if (partialCount > 0) {
        return `${partialCount} of ${model.capabilities.length} partial`;
      }
      return "Not reported";
    }
    case "agents": {
      if (model.totalAgentCount === 0) return "Nobody yet";
      const head = model.visibleAgents.slice(0, 3).map((a) => a.name).join(", ");
      const more = model.totalAgentCount - Math.min(3, model.visibleAgents.length);
      return more > 0 ? `${head} and ${more} more` : head;
    }
  }
}

function drawRamWave(
  sheet: LineSheet,
  usedGb: number,
  highGb: number,
  maxGb: number,
) {
  const { ctx, width, height, time, ink } = sheet;
  if (width <= 0 || height <= 0) return;
  const ceiling = Math.max(maxGb, usedGb, 1) * 1.08;
  const toY = (gb: number) => height - 3 - ((height - 8) * gb) / ceiling;

  ctx.save();
  ctx.setLineDash([3, 4]);
  for (const [val, alpha] of [
    [highGb, 0.28],
    [maxGb, 0.5],
  ] as const) {
    ctx.beginPath();
    ctx.moveTo(0, toY(val));
    ctx.lineTo(width, toY(val));
    ctx.strokeStyle = ink;
    ctx.globalAlpha = alpha;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  ctx.setLineDash([]);

  for (let layer = 0; layer < 8; layer += 1) {
    const scale = 1 - layer / 8;
    ctx.beginPath();
    for (let x = 0; x <= width; x += 3) {
      const ramp = 0.66 + 0.34 * Math.min(1, (x / Math.max(1, width)) * 1.3);
      const val = Math.max(0.2, usedGb * ramp) * scale;
      const y = toY(val) + Math.sin(x * 0.03 + layer * 0.7 + time * 0.35) * 1.1 * scale;
      if (x === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = ink;
    ctx.globalAlpha = layer === 0 ? 0.92 : 0.1 + 0.22 * scale;
    ctx.lineWidth = layer === 0 ? 1.4 : 0.8;
    ctx.stroke();
  }
  ctx.restore();
}

export function HarnessPageDeco({
  ui,
  harness,
  initialSection,
}: HarnessPageDecoProps) {
  const { state, commands } = useHarnessPage({
    ui,
    harness,
    initialSection: initialSection ?? "start",
  });
  const { model, savingRam, ramFeedback } = state;

  const [openSection, setOpenSection] = useState<HarnessSectionId | null>(
    initialSection ?? null,
  );
  const [activityHover, setActivityHover] = useState(-1);
  const portraitWaveProbeRef = useRef<HTMLSpanElement | null>(null);
  const activityWaveProbeRef = useRef<HTMLSpanElement | null>(null);
  const faintProbeRef = useRef<HTMLSpanElement | null>(null);
  const titleProbeRef = useRef<HTMLSpanElement | null>(null);

  // Local stepper values synced with RAM store when harness or saved limits change
  const [ownLimits, setOwnLimits] = useState(model.ram.hasOwnLimits);
  const [highGb, setHighGb] = useState(model.ram.highGb);
  const [maxGb, setMaxGb] = useState(model.ram.maxGb);
  const [agyGogc, setAgyGogc] = useState<"50" | "100">(model.ram.agyGogc);

  useEffect(() => {
    setOwnLimits(model.ram.hasOwnLimits);
    setHighGb(model.ram.highGb);
    setMaxGb(model.ram.maxGb);
    setAgyGogc(model.ram.agyGogc);
  }, [
    harness,
    model.ram.hasOwnLimits,
    model.ram.highGb,
    model.ram.maxGb,
    model.ram.agyGogc,
  ]);

  useEffect(() => {
    if (model.installed === false) {
      setOpenSection(null);
    }
  }, [model.installed]);

  // Escape closes open detail section unless handled elsewhere (menu/input)
  useEffect(() => {
    if (!openSection) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape") return;
      setOpenSection(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [openSection]);

  const toggleSection = (id: HarnessSectionId) => {
    setOpenSection((prev) => {
      const next = prev === id ? null : id;
      if (next) commands.selectSection(next);
      return next;
    });
  };

  const commitRamChange = useCallback(
    (next: {
      ownLimits: boolean;
      highGb: number;
      maxGb: number;
      agyGogc?: "50" | "100";
    }) => {
      setOwnLimits(next.ownLimits);
      setHighGb(next.highGb);
      setMaxGb(next.maxGb);
      if (next.agyGogc) setAgyGogc(next.agyGogc);
      void commands.saveRamLimits({
        ownLimits: next.ownLimits,
        highGb: next.highGb,
        maxGb: next.maxGb,
        ...(model.ram.isAntigravity
          ? { agyCapGb: model.ram.agyCapGb, agyGogc: next.agyGogc ?? agyGogc }
          : {}),
      });
    },
    [agyGogc, commands, model.ram.agyCapGb, model.ram.isAntigravity],
  );

  const stepLimit = (which: "high" | "max", delta: number) => {
    if (savingRam || !model.ram.canEditLimits) return;
    let nextHigh = highGb;
    let nextMax = maxGb;
    if (which === "high") {
      nextHigh = Math.max(0.5, Math.min(64, Math.round((highGb + delta) * 2) / 2));
      if (nextHigh > nextMax) nextMax = nextHigh;
    } else {
      nextMax = Math.max(0.5, Math.min(64, Math.round((maxGb + delta) * 2) / 2));
      if (nextMax < nextHigh) nextHigh = nextMax;
    }
    commitRamChange({ ownLimits: true, highGb: nextHigh, maxGb: nextMax });
  };

  const activityTotal = useMemo(
    () => model.activityPoints.reduce((acc, n) => acc + n, 0),
    [model.activityPoints],
  );

  const drawRam = useCallback(
    (sheet: LineSheet) => drawRamWave(sheet, model.ram.usedGb ?? 0, highGb, maxGb),
    [model.ram.usedGb, highGb, maxGb],
  );

  const sectionTitle = useMemo(() => {
    if (!openSection) return "";
    for (const group of HARNESS_SECTION_GROUPS) {
      const hit = group.items.find((item) => item.id === openSection);
      if (hit) return hit.label;
    }
    return "";
  }, [openSection]);

  const renderSectionDetail = (id: HarnessSectionId) => {
    switch (id) {
      case "start":
        return (
          <div data-testid="harness-detail-start">
            <p className="nx-hp-note">
              Models available when starting new agents on {model.name}. Each agent can still choose its own model.
            </p>
            {model.modelsSection.status === "loading" ? (
              <div className="nx-hp-skel-stack" data-testid="harness-models-skeleton">
                <div className="nx-hp-skel-line" style={{ width: "62%" }} />
                <div className="nx-hp-skel-line" style={{ width: "48%" }} />
                <div className="nx-hp-skel-line" style={{ width: "54%" }} />
              </div>
            ) : model.modelsSection.status === "unavailable" ? (
              <div>
                <p className="nx-hp-note">Could not read available models right now.</p>
                <button type="button" className="nx-hp-btn" onClick={commands.refreshInventory}>
                  Try again
                </button>
              </div>
            ) : model.modelsSection.models.length > 0 ? (
              <>
                <h3 className="nx-hp-subhead">Available models</h3>
                {model.modelsSection.models.map((item) => {
                  const isDefault =
                    item.id === model.modelsSection.defaultModelId ||
                    item.id === model.modelsSection.suggestedModelId;
                  return (
                    <div key={item.id} className="nx-hp-ln">
                      <span className="nx-hp-ln-main">
                        <span className="nx-hp-nm">{modelDisplayName(item.id)}</span>
                        {item.name && item.name !== modelDisplayName(item.id) ? (
                          <span className="nx-hp-sm">{item.name}</span>
                        ) : null}
                      </span>
                      {isDefault && <span className="nx-hp-fa">default</span>}
                    </div>
                  );
                })}
                {model.modelsSection.defaultEffort && (
                  <div className="nx-hp-ln">
                    <span className="nx-hp-ln-main">
                      <span className="nx-hp-nm">Default effort</span>
                      <span className="nx-hp-sm">How hard new agents think by default</span>
                    </span>
                    <span className="nx-hp-fa">{model.modelsSection.defaultEffort}</span>
                  </div>
                )}
              </>
            ) : (
              <p className="nx-hp-note">
                No model list was reported by {model.name} yet.
              </p>
            )}
          </div>
        );

      case "ask":
        return (
          <div data-testid="harness-detail-ask">
            <p className="nx-hp-note">
              Default permission rules live in {model.name} itself today. You can adjust auto-approval for any individual agent on its Agent page.
            </p>
            <div className="nx-hp-ln">
              <span className="nx-hp-ln-main">
                <span className="nx-hp-nm">Launch modes</span>
                <span className="nx-hp-sm">
                  {model.launchable
                    ? [
                        model.launchable.headed ? "With terminal" : null,
                        model.launchable.headless ? "Without terminal" : null,
                      ]
                        .filter(Boolean)
                        .join(" · ") || "Not launchable"
                    : "Not reported"}
                </span>
              </span>
            </div>
          </div>
        );

      case "read":
        return (
          <div data-testid="harness-detail-read">
            <p className="nx-hp-note">
              Every agent on {model.name} reads {docFilesFor(model.harness)[0]?.name ?? "AGENTS.md"} before its own initial prompt. Editing global harness instruction files is managed outside Lens today.
            </p>
            <div className="nx-hp-ln">
              <span className="nx-hp-ln-main">
                <span className="nx-hp-nm">{docFilesFor(model.harness)[0]?.name ?? "AGENTS.md"}</span>
                <span className="nx-hp-sm">Global instructions for {model.name}</span>
              </span>
            </div>
          </div>
        );

      case "bring":
        return (
          <div data-testid="harness-detail-bring">
            <p className="nx-hp-note">
              Packs and MCP servers configured inside {model.name} itself reach every agent on it. Per-agent skills and tools are managed from each agent’s profile.
            </p>
          </div>
        );

      case "hooks":
        return (
          <div data-testid="harness-detail-hooks">
            <p className="nx-hp-note">
              Steps that Nexus wires into {model.name} so Lens can follow each agent in real time.
            </p>
            <h3 className="nx-hp-subhead">From Nexus</h3>
            {[
              ["Says when it works and when it is done", "So Lens knows its state"],
              ["Brings messages to the agent", "Delivers inbox and bus messages"],
              ["Passes on its questions", "Forwards permission prompts to Lens"],
              ["Counts what the account has left", "Reports running sign-in and allowance"],
            ].map(([title, sub]) => (
              <div key={title} className="nx-hp-ln">
                <span className="nx-hp-ln-main">
                  <span className="nx-hp-nm">{title}</span>
                  <span className="nx-hp-sm">{sub}</span>
                </span>
                <span className="nx-hp-fa">always</span>
              </div>
            ))}
          </div>
        );

      case "ver":
        return (
          <div data-testid="harness-detail-ver">
            <p className="nx-hp-ram-big">
              <b>{model.versionLabel ?? (model.installed === false ? "Not installed" : "Installed")}</b>{" "}
              on this computer
            </p>
            <div className="nx-hp-ln">
              <span className="nx-hp-ln-main">
                <span className="nx-hp-nm">Sign-in</span>
                <span className="nx-hp-sm">
                  {model.signedInState === "signed_in"
                    ? "Signed in"
                    : model.signedInState === "signed_out"
                      ? "Not signed in"
                      : "Not reported"}
                </span>
              </span>
            </div>
            <div className="nx-hp-actions" style={{ marginTop: "0.875rem" }}>
              <button
                type="button"
                className="nx-hp-btn"
                onClick={commands.refreshInventory}
              >
                <RefreshCw aria-hidden="true" />
                Check again
              </button>
            </div>
          </div>
        );

      case "ram": {
        const used = model.ram.usedGb;
        const pct = used !== null ? Math.min(100, (used / Math.max(0.5, maxGb)) * 100) : 0;
        const highPct = Math.min(100, (highGb / Math.max(0.5, maxGb)) * 100);
        return (
          <div data-testid="harness-detail-ram">
            {model.ram.status === "loading" ? (
              <div className="nx-hp-skel-stack" data-testid="harness-ram-skeleton">
                <div className="nx-hp-skel-line" style={{ width: "55%" }} />
                <div className="nx-hp-skel-line" style={{ width: "90%" }} />
                <div className="nx-hp-skel-line" style={{ width: "75%" }} />
              </div>
            ) : (
              <>
                <p className="nx-hp-ram-big">
                  <b>{used !== null ? formatGb(used) : "No reading"}</b>{" "}
                  {used !== null
                    ? `${
                        model.ram.measuredAgentCount > 0 &&
                        model.ram.measuredAgentCount < model.totalAgentCount
                          ? `for the ${model.ram.measuredAgentCount} of ${model.totalAgentCount} that ${model.ram.measuredAgentCount === 1 ? "reports" : "report"} it`
                          : `for ${model.ram.measuredAgentCount} agent${model.ram.measuredAgentCount === 1 ? "" : "s"}`
                      }${
                        model.ram.biggestGb !== null && model.ram.measuredAgentCount > 1
                          ? `, the biggest uses ${formatGb(model.ram.biggestGb)}`
                          : ""
                      }`
                    : "No running agents reported RAM on this computer"}
                </p>

                {used !== null && (
                  <>
                    <div className="nx-hp-wave-box">
                      <LineFigure draw={drawRam} />
                    </div>
                    <span
                      className="nx-hp-gauge"
                      role="img"
                      aria-label={`${formatGb(used)} in use, slows down at ${formatGb(highGb)}, stops at ${formatGb(maxGb)}`}
                    >
                      <i
                        className={`nx-hp-gauge-fill${used > highGb ? " is-warn" : ""}`}
                        style={{ width: `${pct}%` }}
                      />
                      <span
                        className="nx-hp-gauge-mark"
                        style={{ left: `${highPct}%` }}
                        aria-hidden="true"
                      />
                    </span>
                    <div className="nx-hp-gauge-labels">
                      <span>{formatGb(used)} in use</span>
                      <span>slows down at {formatGb(highGb)}</span>
                      <span>stops at {formatGb(maxGb)}</span>
                    </div>
                  </>
                )}

                <label className="nx-hp-ln">
                  <span className="nx-hp-ln-main">
                    <span className="nx-hp-nm">Own limits for {model.name}</span>
                    <span className="nx-hp-sm">
                      {ownLimits
                        ? "Each of its agents follows these"
                        : `Its agents follow the limits for everyone, ${formatGb(model.ram.globalHighGb)} and ${formatGb(model.ram.globalMaxGb)}`}
                    </span>
                  </span>
                  <span className="nx-hp-switch">
                    <input
                      type="checkbox"
                      role="switch"
                      aria-label={`Own limits for ${model.name}`}
                      checked={ownLimits}
                      disabled={savingRam || !model.ram.canEditLimits}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        commitRamChange({
                          ownLimits: checked,
                          highGb: checked ? highGb : model.ram.globalHighGb,
                          maxGb: checked ? maxGb : model.ram.globalMaxGb,
                        });
                      }}
                    />
                    <span className="nx-hp-switch-track" />
                  </span>
                </label>

                {ownLimits && (
                  <>
                    <div className="nx-hp-ln">
                      <span className="nx-hp-ln-main">
                        <span className="nx-hp-nm">Slow down at</span>
                        <span className="nx-hp-sm">The agent keeps working, only slower</span>
                      </span>
                      <span className="nx-hp-stepper">
                        <button
                          type="button"
                          className="nx-hp-btn nx-hp-btn-quiet"
                          aria-label="Slow down less"
                          disabled={savingRam || !model.ram.canEditLimits}
                          onClick={() => stepLimit("high", -0.5)}
                        >
                          <Minus aria-hidden="true" />
                        </button>
                        <b>{formatGb(highGb)}</b>
                        <button
                          type="button"
                          className="nx-hp-btn nx-hp-btn-quiet"
                          aria-label="Slow down more"
                          disabled={savingRam || !model.ram.canEditLimits}
                          onClick={() => stepLimit("high", 0.5)}
                        >
                          <Plus aria-hidden="true" />
                        </button>
                      </span>
                    </div>
                    <div className="nx-hp-ln">
                      <span className="nx-hp-ln-main">
                        <span className="nx-hp-nm">Stop at</span>
                        <span className="nx-hp-sm">The agent stops and starts again</span>
                      </span>
                      <span className="nx-hp-stepper">
                        <button
                          type="button"
                          className="nx-hp-btn nx-hp-btn-quiet"
                          aria-label="Stop at less"
                          disabled={savingRam || !model.ram.canEditLimits}
                          onClick={() => stepLimit("max", -0.5)}
                        >
                          <Minus aria-hidden="true" />
                        </button>
                        <b>{formatGb(maxGb)}</b>
                        <button
                          type="button"
                          className="nx-hp-btn nx-hp-btn-quiet"
                          aria-label="Stop at more"
                          disabled={savingRam || !model.ram.canEditLimits}
                          onClick={() => stepLimit("max", 0.5)}
                        >
                          <Plus aria-hidden="true" />
                        </button>
                      </span>
                    </div>
                  </>
                )}

                {model.ram.isAntigravity && (
                  <div className="nx-hp-ln">
                    <span className="nx-hp-ln-main">
                      <span className="nx-hp-nm">Free up RAM</span>
                      <span className="nx-hp-sm">More often keeps memory lower at a small speed cost</span>
                    </span>
                    <span className="nx-hp-seg" role="group" aria-label="Free up RAM">
                      {(
                        [
                          ["100", "Normal"],
                          ["50", "Often"],
                        ] as const
                      ).map(([val, label]) => (
                        <button
                          key={val}
                          type="button"
                          aria-pressed={agyGogc === val}
                          disabled={savingRam || !model.ram.canEditLimits}
                          onClick={() =>
                            commitRamChange({
                              ownLimits,
                              highGb,
                              maxGb,
                              agyGogc: val,
                            })
                          }
                        >
                          {label}
                        </button>
                      ))}
                    </span>
                  </div>
                )}

                {savingRam && (
                  <p className="nx-hp-feedback" role="status">
                    Saving RAM limits…
                  </p>
                )}
                {!savingRam && ramFeedback.text && (
                  <p
                    className={`nx-hp-feedback${ramFeedback.failed ? " is-failed" : ""}`}
                    role={ramFeedback.failed ? "alert" : "status"}
                  >
                    {ramFeedback.text}
                  </p>
                )}
                <p className="nx-hp-note" style={{ marginTop: "0.75rem" }}>
                  Counts from the next start of each agent. An agent with limits of its own keeps them.
                </p>
              </>
            )}
          </div>
        );
      }

      case "acc":
        return (
          <div data-testid="harness-detail-acc">
            {model.accountsStatus === "loading" ? (
              <div className="nx-hp-skel-stack" data-testid="harness-accounts-skeleton">
                <div className="nx-hp-skel-line" style={{ width: "60%" }} />
                <div className="nx-hp-skel-line" style={{ width: "50%" }} />
              </div>
            ) : model.accountsStatus === "unavailable" ? (
              <p className="nx-hp-note">Could not read accounts right now.</p>
            ) : model.accounts.length > 0 ? (
              <>
                <p className="nx-hp-note">
                  Accounts available for {model.name}. Every agent can run on its own account.
                </p>
                {model.accounts.map((acc) => (
                  <div key={acc.id} className="nx-hp-ln">
                    <span className="nx-hp-ln-main">
                      <span className="nx-hp-nm">{acc.label}</span>
                      <span className="nx-hp-sm">
                        {acc.limitNote}
                        {acc.attachedAgentCount > 0
                          ? ` · ${acc.attachedAgentCount} agent${acc.attachedAgentCount === 1 ? "" : "s"}`
                          : ""}
                      </span>
                    </span>
                    {acc.remainingPercent !== null && (
                      <span className="nx-hp-bar" aria-hidden="true">
                        <i
                          className={acc.remainingPercent < 15 ? "is-warn" : undefined}
                          style={{ width: `${Math.max(2, Math.min(100, acc.remainingPercent))}%` }}
                        />
                      </span>
                    )}
                  </div>
                ))}
              </>
            ) : (
              <p className="nx-hp-note">
                No {model.name} account is attached in Nexus yet.
              </p>
            )}
            <div className="nx-hp-actions" style={{ marginTop: "0.875rem" }}>
              <button
                type="button"
                className="nx-hp-btn"
                onClick={commands.openProviderManagement}
              >
                Open Provider Management
              </button>
            </div>
          </div>
        );

      case "files":
        return (
          <div data-testid="harness-detail-files">
            <p className="nx-hp-note">
              Configuration files that {model.name} reads when its agents start.
            </p>
            {docFilesFor(model.harness).map((file) => (
              <div key={file.name} className="nx-hp-ln">
                <span className="nx-hp-ln-main">
                  <span className="nx-hp-nm">{file.name}</span>
                  <span className="nx-hp-sm">{file.role}</span>
                </span>
              </div>
            ))}
          </div>
        );

      case "can":
        return (
          <div data-testid="harness-detail-can">
            {model.capabilities.map((cap) => {
              const tone = cap.supported
                ? cap.headedLevel === "supported" && cap.headlessLevel === "supported"
                  ? "working"
                  : "waiting"
                : "offline";
              return (
                <div key={cap.id} className="nx-hp-ln">
                  <span className="nx-hp-ln-main">
                    <span className="nx-hp-nm">{cap.label}</span>
                    <span className="nx-hp-sm">{cap.summary}</span>
                  </span>
                  <i className="nx-hp-dot" data-tone={tone} aria-hidden="true" />
                </div>
              );
            })}
            <p className="nx-hp-note" style={{ marginTop: "0.75rem" }}>
              The program decides what works. Lens shows only what is supported.
            </p>
          </div>
        );

      case "agents":
        return (
          <div data-testid="harness-detail-agents">
            <div className="nx-hp-actions" style={{ paddingBottom: "0.5rem" }}>
              <button
                type="button"
                className="nx-hp-btn nx-hp-btn-key"
                onClick={commands.openNewAgent}
              >
                <Plus aria-hidden="true" />
                New agent on {model.name}
              </button>
              {model.totalAgentCount > 0 && (
                <button
                  type="button"
                  className="nx-hp-btn"
                  onClick={() => commands.openAgents(true)}
                >
                  Show in the list
                </button>
              )}
            </div>
            {model.visibleAgents.length > 0 ? (
              model.visibleAgents.map((agent) => (
                <button
                  key={agent.agentKey}
                  type="button"
                  className="nx-hp-ln"
                  onClick={() => commands.openAgentProfile(agent.agentKey)}
                >
                  <Identicon seed={agent.avatarSeed} className="nx-hp-face" />
                  <span className="nx-hp-ln-main">
                    <span className="nx-hp-nm nx-hp-cut">{agent.name}</span>
                    <span className="nx-hp-sm nx-hp-cut">
                      {agent.workLine ||
                        [agent.project, agent.transportLabel, agent.remoteNode]
                          .filter(Boolean)
                          .join(" · ") ||
                        agent.statusLabel}
                    </span>
                  </span>
                  {agent.ramGb !== null && (
                    <span className="nx-hp-fa">{formatGb(agent.ramGb)}</span>
                  )}
                  <i className="nx-hp-dot" data-tone={agent.status} aria-hidden="true" />
                </button>
              ))
            ) : (
              <p className="nx-hp-note">No agent runs on {model.name} yet.</p>
            )}
            {model.hiddenAgentCount > 0 && (
              <button
                type="button"
                className="nx-hp-btn nx-hp-btn-quiet"
                style={{ marginTop: "0.5rem" }}
                onClick={commands.toggleShowAllAgents}
              >
                Show all {model.totalAgentCount}
              </button>
            )}
          </div>
        );
    }
  };

  return (
    <div className="nx-hp-shell" data-testid="nexus-harness-status">
      <div className="nx-hp-page" data-harness={model.harness}>
      <span className="nx-hp-probe nx-hp-probe-wave" ref={portraitWaveProbeRef} aria-hidden="true" />
      <span className="nx-hp-probe nx-hp-probe-act" ref={activityWaveProbeRef} aria-hidden="true" />
      <span className="nx-hp-probe nx-hp-probe-faint" ref={faintProbeRef} aria-hidden="true" />
      <span className="nx-hp-probe nx-hp-probe-title" ref={titleProbeRef} aria-hidden="true" />
      <section className="nx-hp-po" data-harness={model.harness}>
        <Picture kind="backdrop" name="agents" className="nx-hp-po-cv"><PortraitWaves
          offline={model.installed === false || model.offline}
          probeRef={portraitWaveProbeRef}
          className="nx-hp-po-cv"
        /></Picture>
        <button
          type="button"
          className="nx-hp-back"
          onClick={() => commands.openAgents(false)}
          data-testid="harness-back-btn"
        >
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Agents</span>
        </button>

        <div className="nx-hp-medallion-wrap">
          <span className="nx-hp-medallion">
            <HarnessMark harness={model.harness} size={72} />
          </span>
        </div>

        <div className="nx-hp-title-block">
          <p className="nx-hp-status-line">
            <i className="nx-hp-dot" data-tone={model.statusTone} aria-hidden="true" />
            <span>{model.statusLabel}</span>
          </p>
          <h1>{model.name}</h1>
          {model.versionLabel ? (
            <p className="nx-hp-status-line">
              <span>Version {model.versionLabel}</span>
            </p>
          ) : model.installed === false ? (
            <p className="nx-hp-status-line">
              <span>Not installed on this computer</span>
            </p>
          ) : null}
        </div>

        <div className="nx-hp-switcher" role="group" aria-label="Harness">
          {model.switchers.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nx-hp-switch-btn${item.installed === false ? " is-uninstalled" : ""}`}
              aria-pressed={item.active}
              aria-label={item.name}
              title={item.installed === false ? `${item.name}, not installed` : item.name}
              onClick={() => commands.switchHarness(item.id)}
              data-testid={`harness-switch-${item.id}`}
            >
              <HarnessMark harness={item.id} size={18} />
            </button>
          ))}
        </div>
      </section>

      <section className="nx-hp-pr">
        {model.installed === false ? (
          <div data-testid="harness-not-installed">
            <p className="nx-hp-headline">{model.name} is not on this computer yet</p>
            <p className="nx-hp-note">
              Install {model.name} on this computer and sign in once, then Nexus can launch agents on it.
            </p>
            <div className="nx-hp-actions" style={{ marginTop: "1rem" }}>
              <button
                type="button"
                className="nx-hp-btn nx-hp-btn-key"
                onClick={commands.refreshInventory}
              >
                <RefreshCw aria-hidden="true" />
                Check again
              </button>
              <button
                type="button"
                className="nx-hp-btn"
                onClick={() => commands.openAgents(false)}
              >
                Open Agents
              </button>
            </div>
          </div>
        ) : (
          <>
            <p className="nx-hp-headline">{model.summaryHeadline}</p>
            <div className="nx-hp-actions">
              <button
                type="button"
                className="nx-hp-btn nx-hp-btn-key"
                onClick={commands.openNewAgent}
                data-testid="harness-new-agent-btn"
              >
                <Plus aria-hidden="true" />
                New agent
              </button>
              <button
                type="button"
                className="nx-hp-btn"
                onClick={commands.refreshInventory}
                data-testid="harness-refresh-btn"
              >
                <RefreshCw aria-hidden="true" />
                Refresh
              </button>
            </div>

            {model.totalAgentCount > 0 && (
              <div className="nx-hp-act">
                <div className="nx-hp-act-head">
                  <span>
                    <b>{activityTotal.toLocaleString()} messages</b> in the last 42 hours
                  </span>
                </div>
                <ActivityGraph
                  points={model.activityPoints}
                  styleMode="wave"
                  waveProbeRef={activityWaveProbeRef}
                  faintProbeRef={faintProbeRef}
                  accentProbeRef={titleProbeRef}
                  onHoverIndex={setActivityHover}
                  hoverIndex={activityHover}
                  className="nx-hp-act-canvas"
                />
              </div>
            )}

            <div className={`nx-hp-sections${openSection ? " has-detail" : ""}`}>
              <div className="nx-hp-rail">
                {HARNESS_SECTION_GROUPS.map((group) => {
                  const visibleItems = group.items.filter((item) => {
                    if (item.id === "ver" && !model.versionLabel && model.installed !== false) {
                      return false;
                    }
                    return true;
                  });
                  if (visibleItems.length === 0) return null;
                  return (
                    <div key={group.id}>
                      <h3>{group.title}</h3>
                      {visibleItems.map((item) => {
                        const showModelRetry =
                          item.id === "start" &&
                          model.modelsSection.status === "unavailable" &&
                          !openSection;
                        return (
                          <div key={item.id} className="nx-hp-row-wrap">
                            <button
                              type="button"
                              className="nx-hp-sec-btn"
                              aria-expanded={openSection === item.id}
                              onClick={() => toggleSection(item.id)}
                              data-testid={`harness-sec-${item.id}`}
                            >
                              <span className="nx-hp-sec-icon">{sectionIcon(item.id)}</span>
                              <span className="nx-hp-sec-label">{item.label}</span>
                              <span className="nx-hp-sec-summary">
                                {sectionSummary(item.id, model)}
                              </span>
                            </button>
                            {showModelRetry ? (
                              <button
                                type="button"
                                className="nx-hp-btn nx-hp-btn-quiet nx-hp-row-retry"
                                onClick={commands.refreshInventory}
                              >
                                Try again
                              </button>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>

              {openSection && (
                <div className="nx-hp-detail" data-testid="harness-detail-pane">
                  <div className="nx-hp-detail-head">
                    <h2>{sectionTitle}</h2>
                    <button
                      type="button"
                      className="nx-hp-btn nx-hp-btn-quiet"
                      aria-label="Close section"
                      onClick={() => setOpenSection(null)}
                    >
                      <X aria-hidden="true" />
                    </button>
                  </div>
                  {renderSectionDetail(openSection)}
                </div>
              )}
            </div>
          </>
        )}
      </section>
      </div>
    </div>
  );
}
