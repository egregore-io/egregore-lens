// The wire's New-agent modal (internal/wire/variants/nexus-new-agent.payload.html)
// made real: @name (launch gated on it), harness chips with the real marks,
// Project/Role grid, working directory, progressive "+ Join channels on boot"
// and "+ Add initial prompt", Headed-PTY/Headless mode toggle, ghost Cancel +
// primary Launch. Hosted on the shared ModalDialog and portalled to
// document.body — an inline modal gets clipped by the rail (bit Owner live
// 2026-07-10).
import { useState } from "react";
import { createPortal } from "react-dom";
import { humanErrorMessage } from "@/lib/humanErrors";
import { ModalDialog } from "@/ui/design/patterns/frames";
import type { NexusUi } from "../runtime";
import {
  type LaunchableHarness,
  type NexusAgentLaunchArgs,
  type NexusAgentLaunchResult,
} from "../model";
import { HarnessMark } from "../shared";
import { launchBootLine, launchFirstPrompt } from "../roleDriver";

const HARNESSES: readonly LaunchableHarness[] = [
  "claude",
  "codex",
  "opencode",
  "hermes",
];

export function HarnessChoices({ kind, setKind }: {
  kind: LaunchableHarness;
  setKind(kind: LaunchableHarness): void;
}) {
  return (
    <div className="nx-newagent-chips" role="radiogroup" aria-label="Harness">
      {HARNESSES.map((harness) => (
        <button
          key={harness}
          type="button"
          role="radio"
          aria-checked={kind === harness}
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
}: {
  ui: NexusUi;
  onClose: () => void;
  onLaunched: (name: string) => void;
}) {
  const [kind, setKind] = useState<LaunchableHarness>("claude");
  const [name, setName] = useState("");
  const [project, setProject] = useState("");
  const [role, setRole] = useState("");
  const [cwd, setCwd] = useState("");
  const [prompt, setPrompt] = useState("");
  const [promptOpen, setPromptOpen] = useState(false);
  const [channelsOpen, setChannelsOpen] = useState(false);
  const [joined, setJoined] = useState<ReadonlySet<string>>(new Set());
  const [headless, setHeadless] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
    const body = {
      kind,
      name: clean,
      ...(role.trim() ? { role: role.trim() } : {}),
      ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
      ...(project.trim() ? { project: project.trim() } : {}),
      // R-012: the launch's first prompt starts with the one boot line naming
      // the skills to load; a typed prompt follows it in the same launch, so
      // it reaches exactly this agent and is never lost after launch.
      initialPrompt: launchFirstPrompt(launchBootLine(project), prompt),
      ...(headless ? { headless: true } : {}),
    } satisfies NexusAgentLaunchArgs;
    try {
      const result = await ui.ctx.backend.invoke<NexusAgentLaunchResult>(
        "agent_launch",
        body,
      );
      // Join-on-boot: best-effort per channel, AFTER the launch succeeded.
      for (const channel of joined) {
        try {
          await ui.addThreadMember(channel, result.name);
        } catch {
          // addThreadMember already reported through ctx.fail — keep joining
          // the rest; a failed join must not orphan a successful launch.
        }
      }
      await ui.store.refresh();
      onLaunched(result.name);
    } catch (err) {
      setError(humanErrorMessage(err, "Could not launch agent."));
      ui.ctx.fail("nexus.agent_launch", err);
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
      overlayClassName="nx-modal-overlay"
      panelClassName="nx-modal-panel"
      titlebarClassName="nx-modal-titlebar"
    >
      <label className="nx-field-label" htmlFor="nx-newagent-name">
        Name
      </label>
      <div className="nx-input">
        <span className="nx-input-prefix">@</span>
        <input
          id="nx-newagent-name"
          className="nx-input-field"
          placeholder="e.g. piper"
          autoComplete="off"
          autoFocus
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </div>

      <label className="nx-field-label">Harness</label>
      <HarnessChoices kind={kind} setKind={setKind} />

      <div className="nx-newagent-grid2">
        <div>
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
        </div>
        <div>
          <label className="nx-field-label" htmlFor="nx-newagent-role">
            Role <span className="nx-field-optional">optional</span>
          </label>
          <div className="nx-input">
            <input
              id="nx-newagent-role"
              className="nx-input-field"
              placeholder="e.g. reviewer"
              value={role}
              onChange={(event) => setRole(event.target.value)}
            />
          </div>
        </div>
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
            role="listbox"
            aria-label="Channels"
          >
            {channels.map((channel) => (
              <button
                key={channel}
                type="button"
                className="nx-newagent-channel"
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
      <div className="nx-newagent-modes">
        <button
          type="button"
          className="nx-newagent-mode"
          data-on={!headless}
          onClick={() => setHeadless(false)}
        >
          Headed PTY
          <small>
            daemon-owned terminal — anyone can attach:{" "}
            <code>nexus attach &lt;name&gt;</code>
          </small>
        </button>
        <button
          type="button"
          className="nx-newagent-mode"
          data-on={headless}
          onClick={() => setHeadless(true)}
        >
          Headless
          <small>ACP + MCP · no TUI</small>
        </button>
      </div>

      {error ? (
        <div className="nx-error" role="alert">
          {error}
        </div>
      ) : null}
      <div className="nx-modal-actions">
        <button type="button" className="nx-btn nx-btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="nx-btn nx-btn-primary"
          disabled={!clean || launching}
          onClick={() => void launch()}
        >
          {launching ? "Launching…" : "Launch agent"}
        </button>
      </div>
    </ModalDialog>,
    document.body,
  );
}
