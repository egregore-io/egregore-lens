import { missingHarnessHint } from "../harnesses";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Plus } from "lucide-react";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { Button, Input } from "@/ui/design/primitives/controls";
import type { ProjectNexusUi } from "../ProjectNexusIntegration";
import type { ProjectIntegrationRenderProps, ProjectRuntimeLinkActions } from "../plugin-api";
import {
  isHumanMember, isRemoteMember, type LaunchableHarness,
  type NexusAgentLaunchArgs, type NexusAgentLaunchResult,
} from "../model";
import { NEXUS_AGENT_LINK_KIND, gatewaySourceProblem } from "../projectNexusLinkWrite";
import { launchBootLine, launchFirstPrompt } from "../roleDriver";
import { isRosterCurrentForAuthority, isThreadsCurrentForAuthority, membershipThread, type NexusSnapshot } from "../store";
import { HarnessChoices } from "./NewAgentModal";

type Project = NonNullable<ProjectIntegrationRenderProps["agentLaunch"]>;
type Props = {
  ui: ProjectNexusUi;
  snapshot: NexusSnapshot;
  project: Project;
  projectId: string;
  pending: boolean;
  actions?: ProjectRuntimeLinkActions;
};
type Channel = { name: string; threadId: string };
type LaunchSource = {
  gatewayUrl: string;
  sourceEpoch: number;
  generation: string | undefined;
  projectName: string;
  initialPrompt: string;
};

function launchSource({ project, ui }: Props, initialPrompt = ""): LaunchSource | null {
  const current = ui.store.getSnapshot();
  const gatewayUrl = current.status?.gatewayUrl;
  if (!ui.ctx || ui.store.replacingPublishedAuthority || !gatewayUrl || gatewaySourceProblem(gatewayUrl) ||
      !isRosterCurrentForAuthority(current) || current.status?.writeAuthenticated === false) return null;
  return {
    gatewayUrl, sourceEpoch: current.sourceEpoch ?? 0, generation: current.status?.sourceGeneration ?? undefined,
    projectName: project.projectName, initialPrompt,
  };
}

export function ProjectAgentLauncher(props: Props) {
  const { project, pending } = props;
  const [source, setSource] = useState<LaunchSource | null>(null);
  const requested = project.request;
  const handled = useRef<string | null>(null);
  const [notice, setNotice] = useState("");
  const unavailable = "Connect to Nexus and refresh the agent list before launching.";
  function open(prompt = "") {
    const target = launchSource(props, prompt);
    setNotice(target ? "" : unavailable);
    setSource(target);
  }
  useEffect(() => {
    if (requested?.action !== "launch" || handled.current === requested.id || pending || !props.snapshot.status) return;
    handled.current = requested.id;
    if (source) setNotice("Finish the current launch before opening another.");
    else open(requested.initialPrompt);
    if (!project.dialogOnly) project.onConsumed?.(requested.id);
  }, [requested, project, props.snapshot, pending, source]);
  const enabled = Boolean(launchSource(props));
  return <>
    {!project.dialogOnly && <Button size="sm" variant="primary" disabled={pending || !enabled}
      title={enabled ? undefined : unavailable} onClick={() => open()}>
      <Plus aria-hidden="true" size={15} /> Launch agent
    </Button>}
    {notice && <span role="alert">{notice}
      {project.dialogOnly && requested && <Button onClick={() => project.onConsumed?.(requested.id)}>Dismiss</Button>}
    </span>}
    {source && createPortal(
      <LaunchDialog {...props} source={source} close={() => {
        setSource(null);
        if (project.dialogOnly && requested) project.onConsumed?.(requested.id);
      }} />,
      document.body,
    )}
  </>;
}

type Step = "edit" | "review" | "result";
type Followup = "link" | Channel;
type Outcome = "done" | "failed" | "waiting";
const operationKey = (op: Followup) => op === "link" ? op : "join:" + op.threadId;
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

function LaunchDialog(props: Props & { source: LaunchSource; close(): void }) {
  const { ui, snapshot, project, projectId, source, actions, close } = props;
  const [step, setStep] = useState<Step>("edit");
  const [name, setName] = useState("");
  const [kind, setKind] = useState<LaunchableHarness>("claude");
  const [headless, setHeadless] = useState(false);
  const [opencodeHeadedAllowed, setOpencodeHeadedAllowed] = useState<boolean>(true);
  useLayoutEffect(() => {
    if (kind !== "opencode") return;
    let cancelled = false;
    type AvailabilityPayload = {
      harnesses?: Array<{ kind: string; launchable?: { headed?: boolean; headless?: boolean } }>;
    };
    const maybeReader = (ui as { readHarnessAvailability?: () => Promise<AvailabilityPayload> }).readHarnessAvailability;
    const readAvail: Promise<AvailabilityPayload> | undefined =
      typeof maybeReader === "function"
        ? maybeReader.call(ui)
        : source.gatewayUrl !== "bridge://local"
          ? ui.ctx?.backend?.invoke<AvailabilityPayload>("harness_availability", {})
          : undefined;
    if (!readAvail) return;
    void readAvail
      .then((res: AvailabilityPayload) => {
        if (cancelled) return;
        const oc = res?.harnesses?.find((h) => h.kind === "opencode");
        if (oc?.launchable?.headed === false) {
          setOpencodeHeadedAllowed(false);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [ui, kind, source.gatewayUrl]);
  const opencodeHeadedBlocked = kind === "opencode" && !opencodeHeadedAllowed;
  const effectiveHeadless = opencodeHeadedBlocked ? true : headless;
  const [folder, setFolder] = useState<Project["folders"][number] | undefined>(project.folders[0]);
  const [prompt, setPrompt] = useState(source.initialPrompt);
  const [link, setLink] = useState(Boolean(actions));
  const [channels, setChannels] = useState<Channel[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<NexusAgentLaunchResult | null>(null);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [boot, setBoot] = useState("");
  const latest = useRef<typeof props | null>(props);
  const inFlight = useRef(false);
  const launched = useRef(false);
  useLayoutEffect(() => {
    latest.current = props;
    return () => { latest.current = null; };
  });
  const clean = name.trim();
  const archived = ui.archivedThreadNames?.();
  const choices = ui.addThreadMember && isThreadsCurrentForAuthority(snapshot)
    ? snapshot.threads.flatMap(thread => thread.threadId && !archived?.has(thread.name)
      ? [{ threadId: thread.threadId, name: thread.name }] : [])
    : [];
  const followups: Followup[] = link ? ["link", ...channels] : channels;
  const duplicate = (live: NexusSnapshot) => live.members.some(member => sameName(member.name, clean));

  function current() {
    const host = latest.current;
    if (!host || host.ui !== ui || host.projectId !== projectId) return false;
    const next = launchSource(host);
    return next?.gatewayUrl === source.gatewayUrl && next.sourceEpoch === source.sourceEpoch &&
      next.generation === source.generation && next.projectName === source.projectName;
  }

  function channelReady(channel: Channel) {
    const live = ui.store.getSnapshot();
    return isThreadsCurrentForAuthority(live) && !ui.archivedThreadNames?.().has(channel.name) &&
      Boolean(membershipThread(live, channel.name, { ...source, threadId: channel.threadId }));
  }

  function canLaunch() {
    if (!current() || (folder && !latest.current?.project.folders.some(f => f.id === folder.id && f.path === folder.path)) ||
        channels.some(channel => !channelReady(channel))) {
      setError("The project, folder, channel or Gateway changed. Reopen the launch form.");
      return false;
    }
    if (!clean || duplicate(ui.store.getSnapshot())) {
      setError("Choose an unused name or link an existing agent.");
      return false;
    }
    return true;
  }

  // A name alone never authorizes a link or a join. Late results cannot be
  // applied to a subsequent project visit or to a replacement session.
  function exactAgentId(receipt: NexusAgentLaunchResult) {
    if (!current() || !receipt.sessionId || receipt.name !== clean) return null;
    const matches = ui.store.getSnapshot().members.filter(member =>
      !isRemoteMember(member) && !isHumanMember(member) && sameName(member.name, clean));
    const only = matches.length === 1 ? matches[0] : null;
    if (only?.sessionId === receipt.sessionId && only.agentId?.trim()) {
      return only.agentId.trim();
    }
    return receipt.state === "starting" && receipt.agentId?.trim()
      ? receipt.agentId.trim()
      : null;
  }

  async function finish(receipt: NexusAgentLaunchResult, steps: Followup[]) {
    for (const op of steps) {
      const id = exactAgentId(receipt);
      if (!id) {
        setError("Check the launched session on this Gateway before continuing.");
        return;
      }
      const key = operationKey(op);
      try {
        if (op === "link") {
          const reply = await latest.current?.actions?.add({
            kind: NEXUS_AGENT_LINK_KIND, source: source.gatewayUrl,
            targetId: id, metadata: { label: receipt.name },
          });
          if (reply?.status !== "committed") throw new Error("Project link was not confirmed.");
        } else {
          if (!ui.addThreadMember || !channelReady(op)) throw new Error("This channel changed.");
          await ui.addThreadMember(op.name, receipt.name, {
            gatewayUrl: source.gatewayUrl, sourceEpoch: source.sourceEpoch, threadId: op.threadId,
          });
        }
        setOutcomes(previous => ({ ...previous, [key]: "done" }));
      } catch {
        setOutcomes(previous => ({ ...previous, [key]: "failed" }));
      }
    }
  }

  async function run(op?: Followup) {
    if (inFlight.current || !latest.current) return;
    if (!launched.current && !canLaunch()) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try {
      let receipt = result;
      if (!launched.current) {
        const returnWhenStarting =
          effectiveHeadless &&
          ui.store.getSnapshot().status?.returnWhenStartingAvailable === true;
        const body: NexusAgentLaunchArgs = {
          kind, name: clean, headless: effectiveHeadless, project: source.projectName,
          ...(projectId ? { projectId } : {}),
          ...(folder && { cwd: folder.path }),
          initialPrompt: launchFirstPrompt(boot, prompt),
          expectedGatewayUrl: source.gatewayUrl,
          ...(source.generation && { expectedSourceGeneration: source.generation }),
          ...(returnWhenStarting ? { returnWhenStarting: true } : {}),
        };
        launched.current = true;
        setStep("result");
        receipt =
          typeof ui.launchAgent === "function"
            ? await ui.launchAgent(body)
            : await ui.ctx!.backend.invoke<NexusAgentLaunchResult>("agent_launch", body);
        if (!receipt?.sessionId || receipt.name !== clean) throw new Error("Unexpected launch receipt.");
        setResult(receipt);
        if (receipt.state === "starting" && receipt.agentId && receipt.sessionId && current()) {
          ui.store.seedStartingMember?.({
            name: receipt.name,
            agentId: receipt.agentId,
            sessionId: receipt.sessionId,
            agent: kind,
            project: source.projectName,
            gatewayUrl: source.gatewayUrl,
          });
          ui.openAgentSession?.(receipt.name, {
            agentId: receipt.agentId,
            sessionId: receipt.sessionId,
            gatewayUrl: source.gatewayUrl,
          });
        }
      }
      if (!current()) {
        setError("The Gateway changed. Check the agent on the original Gateway.");
        return;
      }
      await ui.store.refresh();
      if (!current()) {
        setError("Refresh the original Gateway before continuing.");
        return;
      }
      if (!receipt) {
        setError(duplicate(ui.store.getSnapshot())
          ? "That agent is on the Gateway. Verify its session before linking it."
          : "The launch is unconfirmed. Check the runtime before starting another agent.");
        return;
      }
      await finish(receipt, op ? [op] : followups.filter(item => !outcomes[operationKey(item)]));
    } catch (err) {
      setError(missingHarnessHint(err, kind) ?? "The Gateway did not confirm the result. Check the runtime before continuing.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return <ModalDialog title={step === "edit" ? "Launch agent" : step === "review" ? "Review launch" : "Launch results"}
    onClose={close} closeDisabled={busy} bodyClassName="nx-dialog-form nx-project-launch"
    footer={<>
      {step === "edit" ? <>
        <Button variant="ghost" onClick={close}>Cancel</Button>
        <Button variant="primary" disabled={!clean || duplicate(snapshot) || props.pending} onClick={() => {
          if (!canLaunch()) return;
          setError("");
          setBoot(launchBootLine(projectId));
          setStep("review");
        }}>Review launch</Button>
      </> : step === "review" ? <>
        <Button variant="ghost" onClick={() => setStep("edit")}>Edit</Button>
        <Button variant="primary" disabled={busy || props.pending} onClick={() => void run()}>Launch agent</Button>
      </> : <>
        {error && <Button disabled={busy} onClick={() => void run()}>Check runtime</Button>}
        <Button variant="primary" disabled={busy} onClick={close}>Done</Button>
      </>}
    </>}>
    <strong>{step !== "edit" && "@" + clean + " · "}{source.projectName}</strong>
    {step === "edit" ? <>
      <label>Name<Input autoFocus value={name} placeholder="e.g. Rowan" onChange={e => setName(e.target.value)} /></label>
      {clean && duplicate(snapshot) && <small role="alert">This name is in use. Link the existing agent or choose another name.</small>}
      <HarnessChoices kind={kind} setKind={next => {
        setKind(next);
        if (next === "opencode" && !opencodeHeadedAllowed) setHeadless(true);
      }} />
      <label>Mode<select value={effectiveHeadless ? "headless" : "headed"} onChange={e => setHeadless(e.target.value === "headless")}>
        <option value="headed" disabled={opencodeHeadedBlocked}>Headed</option><option value="headless">Headless</option>
      </select></label>
      {opencodeHeadedBlocked && (
        <small role="status">OpenCode 2 cannot run in a terminal here yet. Start it without a terminal.</small>
      )}
      <label>Working folder<select value={folder?.id ?? ""} onChange={e => setFolder(project.folders.find(f => f.id === e.target.value))}>
        {project.folders.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
        <option value="">Agent home</option>
      </select></label>
      <label>First instruction<textarea rows={3} value={prompt} placeholder="Optional" onChange={e => setPrompt(e.target.value)} /></label>
      {source.initialPrompt && <small>Only the reviewed text above is shared from the thread.</small>}
      {actions && <label className="nx-project-check"><input type="checkbox" checked={link} onChange={e => setLink(e.target.checked)} />
        Link to {source.projectName} after launch</label>}
      {choices.length > 0 && <fieldset><legend>Join after launch</legend>
        {choices.map(channel => <label className="nx-project-check" key={channel.threadId}>
          <input type="checkbox" checked={channels.some(c => c.threadId === channel.threadId)} onChange={e =>
            setChannels(e.target.checked ? [...channels, channel] : channels.filter(c => c.threadId !== channel.threadId))} />
          #{channel.name}</label>)}
      </fieldset>}
    </> : step === "review" ? <>
      <dl>
        <dt>Harness</dt><dd>{kind} · {effectiveHeadless ? "Headless" : "Headed"}</dd>
        <dt>Working folder</dt><dd>{folder?.path || "Agent home"}</dd>
        <dt>Project link</dt><dd>{link ? "Link after launch" : "Do not link"}</dd>
        <dt>Channels</dt><dd>{channels.map(c => "#" + c.name).join(", ") || "None"}</dd>
      </dl>
      <small>{boot}</small>
      {prompt.trim() && <p>{prompt.trim()}</p>}
    </> : <>
      <div role="status">{result ? "Agent launched" : busy ? "Checking launch…" : "Launch unconfirmed"}</div>
      {result && !link && <small>Project link skipped</small>}
      {result && followups.map(op => {
        const key = operationKey(op);
        const status = outcomes[key] ?? "waiting";
        const label = op === "link" ? "Project link" : "#" + op.name;
        return <div className="nx-project-check" key={key}>
          <span>{label} · {status === "done" ? (op === "link" ? "Linked" : "Joined") : status === "failed" ? "Unconfirmed" : "Pending"}</span>
          {status === "failed" && <Button size="xs" disabled={busy} onClick={() => void run(op)}>
            Retry {op === "link" ? "link" : "join " + label}</Button>}
        </div>;
      })}
    </>}
    {error && <div role="alert">{error}</div>}
  </ModalDialog>;
}
