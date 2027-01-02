// The wire's New-agent modal (the design notes)
// made real: @name (launch gated on it), harness chips with the real marks,
// Project, working directory, progressive "+ Join channels on boot"
// and "+ Add initial prompt", Headed-PTY/Headless mode toggle, ghost Cancel +
// primary Launch. Hosted on the shared ModalDialog and portalled to
// document.body — an inline modal gets clipped by the rail (bit the operator during use
// context). No Role field: Nexus is unopinionated and roles live in Lens
//, so the launch never sends one, matching the page.
import { useLaunchMode } from "../launchMode";
import { missingHarnessHint } from "../harnesses";
import { useState } from "react";
import { createPortal } from "react-dom";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { Button } from "@/ui/design/primitives/controls";
import type { NexusSessionLaneAuthority, NexusUi } from "../runtime";
import {
  type LaunchableHarness,
  type NexusAgentLaunchArgs,
  type NexusAgentLaunchResult,
} from "../model";
import { HarnessMark } from "../shared";
import { checkAfterLaunch, firstChatPrompt, type ChatProject } from "../firstChatLaunch";
import { attachPlainActionError, formatAgentActionError } from "../lifecycleErrors";
import { ErrorDetails } from "./ErrorDetails";
import { launchBootLine, launchFirstPrompt } from "../roleDriver";

const HARNESSES: readonly LaunchableHarness[] = [
  "claude",
  "codex",
  "agy",
  "opencode",
  "hermes",
];

export function HarnessChoices({ kind, setKind, choices = HARNESSES }: {
  choices?: readonly LaunchableHarness[];
  kind: LaunchableHarness;
  setKind(kind: LaunchableHarness): void;
}) {
  const selectedIdx = choices.indexOf(kind);
  const tabbableIdx = selectedIdx >= 0 ? selectedIdx : 0;
  return (
    <div
      className="nx-newagent-chips"
      role="radiogroup"
      aria-label="Harness"
      onKeyDown={(event) => {
        if (!choices.length) return;
        const radios = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
        );
        const focusedIndex = radios.indexOf(document.activeElement as HTMLButtonElement);
        const baseIndex = focusedIndex >= 0 ? focusedIndex : tabbableIdx;
        let nextIndex = -1;
        if (event.key === "ArrowRight" || event.key === "ArrowDown") {
          nextIndex = (baseIndex + 1) % choices.length;
        } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
          nextIndex = (baseIndex - 1 + choices.length) % choices.length;
        } else if (event.key === "Home") {
          nextIndex = 0;
        } else if (event.key === "End") {
          nextIndex = choices.length - 1;
        }
        if (nextIndex < 0) return;
        event.preventDefault();
        setKind(choices[nextIndex]!);
        radios[nextIndex]?.focus();
      }}
    >
      {choices.map((harness, index) => (
        <button
          key={harness}
          type="button"
          role="radio"
          aria-checked={kind === harness}
          tabIndex={index === tabbableIdx ? 0 : -1}
          className="nx-newagent-chip"
          data-on={kind === harness}
          onClick={() => setKind(harness)}
        >
          <HarnessMark kind={harness} />
          <span>{harness}</span>
        </button>
      ))}
    </div>
  );
}

export function NewAgentModal({
  ui,
  onClose,
  onLaunched,
  source,
  initialProject, projects = [], initialRole, availability,
  initialName = "",
  initialKind = "claude",
  initialPrompt = "",
}: {
  ui: NexusUi;
  source?: Pick<NexusAgentLaunchArgs, "expectedGatewayUrl" | "expectedSourceGeneration">;
  availability?: readonly {
    kind: LaunchableHarness;
    launchable: { headed: boolean; headless: boolean };
  }[];
  initialProject?: ChatProject;
  projects?: readonly ChatProject[];
  initialRole?: string | null;
  initialName?: string;
  initialKind?: LaunchableHarness;
  initialPrompt?: string;
  onClose: () => void;
  onLaunched: (name: string, authority?: NexusSessionLaneAuthority) => void;
}) {
  const [kind, setKind] = useState<LaunchableHarness>(initialKind);
  const [name, setName] = useState(initialName);
  const [project, setProject] = useState(initialProject?.name ?? "");
  const [cwd, setCwd] = useState("");
  const [prompt, setPrompt] = useState(initialPrompt);
  const [promptOpen, setPromptOpen] = useState(initialPrompt.length > 0);
  const [channelsOpen, setChannelsOpen] = useState(false);
  const [joined, setJoined] = useState<ReadonlySet<string>>(new Set());
  const { offers, headless, setTerminal } = useLaunchMode(ui, kind, availability);
  const [uncertain, setUncertain] = useState("");
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorDetail, setErrorDetail] = useState<string | null>(null);
  const [errorUncertain, setErrorUncertain] = useState(false);

  const archived = ui.archivedThreadNames();
  const channels = ui.store
    .getSnapshot()
    .threads.filter((thread) => !archived.has(thread.name))
    .map((thread) => thread.name);

  const clean = name.trim();

  async function launch() {
    if (!clean || launching) return;
    setLaunching(true);
    setError(null);
    setErrorDetail(null);
    setErrorUncertain(false);
    let requested = false;
    try {
      if (source?.expectedGatewayUrl && uncertain) {
        if (await checkAfterLaunch(ui, uncertain, source.expectedGatewayUrl)) {
          throw new Error(uncertain + " already exists. Check Agents before launching again.");
        }
        setUncertain("");
      }
      const selected = projects.find(p => p.name === project.trim());
      if (initialRole && project.trim() && !selected) throw new Error("Choose an existing project for this role.");
      const returnWhenStarting =
        headless && ui.store.getSnapshot().status?.returnWhenStartingAvailable === true;
      const body = {
        ...source,
        kind,
        name: clean,
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        ...(project.trim() ? { project: project.trim() } : {}),
        // First chat passes null when no role was picked. Keep its prompt
        // policy when the user opens Advanced without choosing a role.
        ...(initialRole !== undefined ? await firstChatPrompt(selected, initialRole, prompt)
          : { initialPrompt: launchFirstPrompt(launchBootLine(selected?.id ?? project), prompt) }),
        ...(headless ? { headless: true } : {}),
        ...(returnWhenStarting ? { returnWhenStarting: true } : {}),
      } satisfies NexusAgentLaunchArgs;
      requested = true;
      const result = typeof ui.launchAgent === "function"
        ? await ui.launchAgent(body)
        : await ui.ctx.backend.invoke<NexusAgentLaunchResult>("agent_launch", body);
      requested = false;
      // Join-on-boot: best-effort per channel, AFTER the launch succeeded.
      for (const channel of joined) {
        try {
          await ui.addThreadMember(channel, result.name);
        } catch {
          // addThreadMember already reported through ctx.fail — keep joining
          // the rest; a failed join must not orphan a successful launch.
        }
      }
      if (result.state === "starting" && result.agentId && result.sessionId) {
        const gatewayUrl =
          source?.expectedGatewayUrl ??
          ui.store.getSnapshot().status?.gatewayUrl ??
          undefined;
        ui.store.seedStartingMember?.({
          name: result.name,
          agentId: result.agentId,
          sessionId: result.sessionId,
          agent: kind,
          project: project.trim() || null,
          role: initialRole ?? null,
          gatewayUrl,
        });
        void ui.store.refresh().catch((err) => ui.ctx.fail("nexus.refresh", err));
        onLaunched(result.name, {
          agentId: result.agentId,
          sessionId: result.sessionId,
          ...(gatewayUrl ? { gatewayUrl } : {}),
        });
      } else {
        try { await ui.store.refresh(); } catch (err) { ui.ctx.fail("nexus.refresh", err); }
        onLaunched(result.name);
      }
    } catch (err) {
      if (requested && source) setUncertain(clean);
      const formatted = formatAgentActionError({
        action: "start",
        agentName: clean || undefined,
        error: err,
      });
      setError(missingHarnessHint(err, kind) ?? formatted.message);
      setErrorDetail(formatted.technicalDetail);
      setErrorUncertain(formatted.uncertain);
      // Retry lives in the form itself so a toast never replays stale form values.
      ui.ctx.fail("nexus.agent_launch", attachPlainActionError(err, formatted));
    } finally {
      setLaunching(false);
    }
  }

  if (typeof document === "undefined") return null;
  return createPortal(
    <ModalDialog
      title="New agent"
      onClose={onClose}
      closeOnOverlayMouseDown
      bodyClassName="nx-dialog-form"
      footer={<>
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="primary"
          disabled={!clean || launching || errorUncertain}
          onClick={() => void launch()}
        >
          {launching ? "Launching…" : error && !errorUncertain ? "Start again" : "Launch agent"}
        </Button>
      </>}
    >
      <label className="nx-field-label" htmlFor="nx-newagent-name">
        Name
      </label>
      <div className="nx-input">
        <span className="nx-input-prefix">@</span>
        <input
          id="nx-newagent-name"
          className="nx-input-field"
          placeholder="e.g. scout"
          autoComplete="off"
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </div>

      <label className="nx-field-label">Harness</label>
      <HarnessChoices kind={kind} choices={availability?.map(item => item.kind)}
        setKind={setKind} />

      <label className="nx-field-label" htmlFor="nx-newagent-project">
        Project <span className="nx-field-optional">optional</span>
      </label>
      <div className="nx-input">
        <input
          id="nx-newagent-project"
          className="nx-input-field"
          placeholder="configured project"
          value={project}
          onChange={(event) => setProject(event.target.value)}
        />
      </div>

      <label className="nx-field-label" htmlFor="nx-newagent-cwd">
        Working directory <span className="nx-field-optional">optional</span>
      </label>
      <div className="nx-input">
        <input
          id="nx-newagent-cwd"
          className="nx-input-field"
          placeholder="~/Projects/egregore-lens"
          value={cwd}
          onChange={(event) => setCwd(event.target.value)}
        />
      </div>

      {channelsOpen ? (
        <div>
          <label className="nx-field-label">
            Join on boot{" "}
            <span className="nx-field-count">{joined.size} selected</span>
          </label>
          <div
            className="nx-newagent-channels"
            role="group"
            aria-label="Channels"
          >
            {channels.map((channel) => (
              <button
                key={channel}
                type="button"
                className="nx-newagent-channel"
                aria-pressed={joined.has(channel)}
                data-on={joined.has(channel)}
                onClick={() =>
                  setJoined((previous) => {
                    const next = new Set(previous);
                    if (next.has(channel)) next.delete(channel);
                    else next.add(channel);
                    return next;
                  })
                }
              >
                <span className="nx-newagent-checkbox" aria-hidden="true" />
                <span>#{channel}</span>
              </button>
            ))}
            {channels.length === 0 ? (
              <div className="nx-rail-empty">No channels yet.</div>
            ) : null}
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="nx-newagent-disclose"
          onClick={() => setChannelsOpen(true)}
        >
          + Join channels on boot
        </button>
      )}

      {promptOpen ? (
        <div>
          <label className="nx-field-label" htmlFor="nx-newagent-prompt">
            Initial prompt
          </label>
          <div className="nx-input">
            <textarea
              id="nx-newagent-prompt"
              className="nx-newagent-textarea"
              placeholder="First instruction the agent wakes with…"
              autoFocus
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
            />
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="nx-newagent-disclose"
          onClick={() => setPromptOpen(true)}
        >
          + Add initial prompt
        </button>
      )}

      <label className="nx-field-label">Mode</label>
      <div className="nx-newagent-modes" role="group" aria-label="Mode">
        {offers.headed && <button
          type="button"
          className="nx-newagent-mode"
          aria-pressed={!headless}
          data-on={!headless}
          onClick={() => setTerminal(true)}
        >
          Headed PTY
          <small>
            daemon-owned terminal — anyone can attach:{" "}
            <code>nexus attach &lt;name&gt;</code>
          </small>
        </button>}
        {offers.headless && <button
          type="button"
          className="nx-newagent-mode"
          aria-pressed={headless}
          data-on={headless}
          onClick={() => setTerminal(false)}
        >
          Headless
          <small>ACP + MCP · no TUI</small>
        </button>}
      </div>
      {kind === "opencode" && !offers.headed && offers.headless ? (
        <small role="status">
          OpenCode 2 cannot run in a terminal here yet. Start it without a terminal.
        </small>
      ) : null}

      {error ? (
        <div className="nx-error" role="alert">
          <div>{error}</div>
          <ErrorDetails detail={errorDetail} />
        </div>
      ) : null}
    </ModalDialog>,
    document.body,
  );
}
