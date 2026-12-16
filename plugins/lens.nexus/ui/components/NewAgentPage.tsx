// v5 New agent page: agent setup on the left, the "Before launch" summary
// on the right. Launches through the same agent_launch body as the modal and,
// like it, joins the chosen channels once the launch has succeeded.
import { useMemo, useState } from "react";
import { CircleCheck, Play } from "lucide-react";
import { Button, Input, Select, Textarea } from "@/ui/design/primitives/controls";
import { FormField } from "@/ui/design/patterns/forms";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { NexusUi } from "../runtime";
import { useNexusSnapshot } from "../hooks";
import {
  harnessLabel,
  suggestAgentName,
  visibleMembers,
  type LaunchableHarness,
  type NexusAgentLaunchArgs,
  type NexusAgentLaunchResult,
} from "../model";
import { launchBootLine, launchFirstPrompt } from "../roleDriver";
import { Identicon } from "../identicon";
import { HarnessMark } from "./HarnessMark";
import { GatewayOfflineMark } from "./StatusBanner";
import { memberProject } from "./NexusDirectory";
import { DetailPage, KeyValueRow, ListRow, PageHeader, Panel } from "./kit";
import "./detailPages.css";

const HARNESSES: readonly LaunchableHarness[] = ["codex", "claude", "opencode", "hermes"];

export function NewAgentView({ ui }: { ui: NexusUi }) {
  const snapshot = useNexusSnapshot(ui.store);
  const offline = Boolean(snapshot.gatewayOffline);
  const members = visibleMembers(snapshot.members);
  const projects = useMemo(
    () => [...new Set(members.map(memberProject).filter((p): p is string => !!p))].sort(),
    [members],
  );
  const [name, setName] = useState(() => suggestAgentName(members.map((m) => m.name)));
  const [kind, setKind] = useState<LaunchableHarness>("codex");
  const [project, setProject] = useState("");
  const [cwd, setCwd] = useState("");
  const [headless, setHeadless] = useState(true);
  const [prompt, setPrompt] = useState("");
  const [joined, setJoined] = useState<ReadonlySet<string>>(new Set());
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const archived = ui.archivedThreadNames();
  const channels = snapshot.threads
    .filter((thread) => !archived.has(thread.name))
    .map((thread) => thread.name);
  const clean = name.trim();

  const toggleChannel = (channel: string) =>
    setJoined((previous) => {
      const next = new Set(previous);
      if (next.has(channel)) next.delete(channel);
      else next.add(channel);
      return next;
    });

  const close = () => ui.ctx.nav.openSurface("nexus", { view: "agents" }, { title: "Nexus" });

  async function launch() {
    if (!clean || launching) return;
    setLaunching(true);
    setError(null);
    const body = {
      kind,
      name: clean,
      ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
      ...(project.trim() ? { project: project.trim() } : {}),
      initialPrompt: launchFirstPrompt(launchBootLine(project), prompt),
      ...(headless ? { headless: true } : {}),
    } satisfies NexusAgentLaunchArgs;
    try {
      const result = await ui.ctx.backend.invoke<NexusAgentLaunchResult>("agent_launch", body);
      // Join on boot: best-effort per channel, after the launch succeeded, with
      // the launch result's name (the daemon may stage an a_* identity).
      for (const channel of joined) {
        try {
          await ui.addThreadMember(channel, result.name);
        } catch {
          // addThreadMember reports through ctx.fail; a failed join must not
          // orphan a successful launch.
        }
      }
      await ui.store.refresh();
      ui.openAgentSession(result.name);
    } catch (err) {
      setError(humanErrorMessage(err, "Could not launch agent."));
      ui.ctx.fail("nexus.agent_launch", err);
    } finally {
      setLaunching(false);
    }
  }

  return (
    <DetailPage data-testid="nexus-new-agent">
      {offline && <GatewayOfflineMark onRetry={() => void ui.store.refresh()} />}
      <PageHeader
        title="New agent"
        subtitle="Choose an identity and a workspace."
        actions={
          <Button variant="outline" onClick={close}>
            Cancel
          </Button>
        }
      />
      <div className="nx-split">
        <Panel title="Agent setup" className="nx-form-panel">
          <div className="nx-form-pair">
            <FormField label="Agent name">
              <Input
                value={name}
                autoComplete="off"
                placeholder="e.g. piper"
                onChange={(e) => setName(e.currentTarget.value)}
              />
            </FormField>
            <FormField label="Harness">
              <Select
                value={kind}
                onChange={(e) => setKind(e.currentTarget.value as LaunchableHarness)}
              >
                {HARNESSES.map((h) => (
                  <option key={h} value={h}>
                    {harnessLabel(h)}
                  </option>
                ))}
              </Select>
            </FormField>
          </div>
          <FormField label="Project">
            <Input
              value={project}
              list="nx-new-agent-projects"
              placeholder="No project"
              onChange={(e) => setProject(e.currentTarget.value)}
            />
            <datalist id="nx-new-agent-projects">
              {projects.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </FormField>
          <FormField label="Working folder">
            <Input
              value={cwd}
              placeholder="~/Projects/egregore-lens"
              onChange={(e) => setCwd(e.currentTarget.value)}
            />
          </FormField>
          <FormField label="Interface">
            <Select
              value={headless ? "headless" : "headed"}
              onChange={(e) => setHeadless(e.currentTarget.value === "headless")}
            >
              <option value="headless">Headless</option>
              <option value="headed">Headed PTY</option>
            </Select>
          </FormField>
          {channels.length ? (
            <FormField as="div" label="Join channels">
              <div className="nx-join-channels" role="group" aria-label="Join channels">
                {channels.map((channel) => (
                  <label key={channel} className="nx-join-channel">
                    <input
                      type="checkbox"
                      checked={joined.has(channel)}
                      onChange={() => toggleChannel(channel)}
                    />
                    #{channel}
                  </label>
                ))}
              </div>
            </FormField>
          ) : null}
          <FormField label="First instruction">
            <Textarea
              rows={4}
              value={prompt}
              placeholder="What should the agent start with?"
              onChange={(e) => setPrompt(e.currentTarget.value)}
            />
          </FormField>
        </Panel>
        <div className="nx-stack">
          <Panel title="Before launch">
            <div className="nx-launch-ident">
              <span className="nx-agent-av">
                <Identicon name={clean || "agent"} />
              </span>
              <strong>{clean || "Unnamed agent"}</strong>
            </div>
            <KeyValueRow label="Account">
              <HarnessMark harness={kind} size={17} />
              Default
            </KeyValueRow>
            <KeyValueRow label="Origin">Local</KeyValueRow>
            <KeyValueRow label="Access">Ask first</KeyValueRow>
            <p className="nx-panel-note">
              {`The agent will join ${project.trim() || "Nexus"} and receive the first instruction.`}
            </p>
            {error ? (
              <p className="nx-form-error" role="alert">
                {error}
              </p>
            ) : null}
            <Button
              variant="primary"
              disabled={!clean || launching || offline}
              onClick={() => void launch()}
            >
              <Play size={15} aria-hidden="true" />
              {launching ? "Launching…" : "Launch agent"}
            </Button>
          </Panel>
          <ListRow
            chevron
            className="nx-launch-accounts"
            leading={<CircleCheck size={18} aria-hidden="true" />}
            title="Manage accounts"
            subtitle="Choose a different account"
            onClick={() =>
              ui.ctx.nav.openSurface(
                "nexus",
                { view: "manager", section: "accounts" },
                { title: "Nexus" },
              )
            }
          />
        </div>
      </div>
    </DetailPage>
  );
}
