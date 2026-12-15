import { useState } from "react";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  suggestAgentName,
  visibleMembers,
  type LaunchableHarness,
  type NexusAgentLaunchArgs,
  type NexusAgentLaunchResult,
} from "../model";
import type { NexusUi } from "../runtime";
import { launchBootLine } from "../roleDriver";

/**
 * The ONE launch form (DRY): hosted by the Dashboard's Agents view and by the
 * chat chooser's Agents section. Builds the `agent_launch` body, refreshes the
 * roster on success, and hands the launched agent to the host via `onLaunched`
 * (the Dashboard opens its terminal; the chooser opens its conversation).
 */
export function LaunchAgentForm({
  ui,
  onLaunched,
  submitLabel = "Launch agent",
}: {
  ui: NexusUi;
  onLaunched: (result: NexusAgentLaunchResult) => void;
  submitLabel?: string;
}) {
  const [kind, setKind] = useState<LaunchableHarness>("claude");
  // The daemon no longer auto-names: a nameless spawn is a staged a_<session>
  // identity, and Lens's conversation layer is name-keyed. Prefill a
  // roster-unique suggestion — the name stays visible and editable (clearing
  // it launches nameless, explicitly).
  const [name, setName] = useState(() =>
    suggestAgentName(
      visibleMembers(ui.store.getSnapshot().members).map(
        (member) => member.name,
      ),
    ),
  );
  const [role, setRole] = useState("");
  const [cwd, setCwd] = useState("");
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function launchAgent() {
    setLaunching(true);
    setError(null);
    const body = {
      kind,
      ...(name.trim() ? { name: name.trim() } : {}),
      ...(role.trim() ? { role: role.trim() } : {}),
      ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
      // R-012: the one boot line naming the skills to load, nothing else.
      initialPrompt: launchBootLine(null),
    } satisfies NexusAgentLaunchArgs;
    try {
      const result = await ui.ctx.backend.invoke<NexusAgentLaunchResult>(
        "agent_launch",
        body,
      );
      await ui.store.refresh();
      onLaunched(result);
    } catch (err) {
      const message = humanErrorMessage(err, "Could not launch agent.");
      setError(message);
      ui.ctx.fail("nexus.agent_launch", err);
    } finally {
      setLaunching(false);
    }
  }

  return (
    <>
      <div className="nx-launch-agent">
        <label className="nx-launch-field">
          <span>Harness</span>
          <select
            aria-label="Harness"
            value={kind}
            onChange={(event) =>
              setKind(event.target.value as LaunchableHarness)
            }
          >
            <option value="claude">claude</option>
            <option value="codex">codex</option>
            <option value="opencode">opencode</option>
            <option value="hermes">hermes</option>
          </select>
        </label>
        <label className="nx-launch-field">
          <span>Agent name</span>
          <input
            aria-label="Agent name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="optional"
          />
        </label>
        <label className="nx-launch-field">
          <span>Role</span>
          <input
            aria-label="Role"
            value={role}
            onChange={(event) => setRole(event.target.value)}
            placeholder="optional"
          />
        </label>
        <label className="nx-launch-field">
          <span>Folder</span>
          {/* The folder the agent WORKS IN. The daemon applies per-harness
              policy: claude spawns in a private per-session folder (transcript
              slug isolation) and is granted this folder via --add-dir; other
              harnesses spawn here directly. */}
          <input
            aria-label="Folder"
            value={cwd}
            onChange={(event) => setCwd(event.target.value)}
            placeholder="optional — folder to work in"
          />
        </label>
        <button
          type="button"
          className="nx-ghostbtn"
          disabled={launching}
          onClick={() => void launchAgent()}
        >
          {launching ? "Launching…" : submitLabel}
        </button>
      </div>
      {error ? (
        <div className="nx-error" role="alert">
          {error}
        </div>
      ) : null}
    </>
  );
}
