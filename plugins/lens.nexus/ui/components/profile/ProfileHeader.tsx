// The profile's compact header: project, presence, name, harness, login,
// Message and Actions, with the avatar on the silver Projects artwork.
import { CircleUserRound, ArrowUpRight, ChevronDown } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import type { NexusUi } from "../../runtime";
import type { NexusSnapshot } from "../../store";
import { harnessLabel, isRemoteMember, remoteNodeOf, type NexusMember } from "../../model";
import { HarnessMark } from "../HarnessMark";
import { memberBinding } from "../AgentActionsMenu";
import { SignInRequiredMark } from "../SignInRequiredMark";
import { SIGN_IN_REQUIRED_LABEL } from "../../model";
import { agentStatus } from "../kit";
import { AgentFace } from "../agentShared";
import type { LoginView } from "./profileSession";

export function originLabel(m: NexusMember) {
  const node = remoteNodeOf(m);
  return node ? `${node} · linked` : isRemoteMember(m) ? "Linked machine" : "This machine · local";
}

export function ProfileHeader({
  ui,
  snapshot,
  member: m,
  project,
  login,
  onActions,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  member: NexusMember;
  project: string | null;
  login: LoginView;
  onActions: () => void;
}) {
  const offline = Boolean(snapshot.gatewayOffline);
  const status = agentStatus(m.presence, offline);
  return (
    <section className="nx-pf-hero" data-testid="nexus-profile">
      <div className="nx-pf-ident">
        <div className="nx-pf-eyebrow">
          {project ? <span className="nx-pf-project">{project}</span> : null}
          <span className="nx-pf-presence" data-tone={status.tone} role="status">
            {status.label === SIGN_IN_REQUIRED_LABEL ? <SignInRequiredMark /> : <i aria-hidden="true" />}
            {status.label}
          </span>
        </div>
        <h1>{m.name}</h1>
        <div className="nx-pf-meta">
          <HarnessMark harness={m.agent} size={15} decorative />
          <span>{harnessLabel(m.agent)}</span>
          <span aria-hidden="true">·</span>
          <span>{originLabel(m)}</span>
        </div>
        <div className="nx-pf-meta" data-testid="nexus-profile-login">
          <CircleUserRound size={15} aria-hidden="true" />
          <span>{offline ? "Login unknown while offline" : login.running ? `Running as ${login.running}` : "Live login not reported"}</span>
          {login.mismatch ? (
            <span className="nx-pf-warn" role="status">
              Set to {login.configured}
            </span>
          ) : null}
        </div>
        <div className="nx-pf-commands">
          <Button variant="primary" onClick={() => ui.openConversation("dm", m.name, memberBinding(m))}>
            Message
            <ArrowUpRight size={15} aria-hidden="true" />
          </Button>
          <Button variant="outline" aria-haspopup="dialog" onClick={onActions}>
            Actions
            <ChevronDown size={15} aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div className="nx-pf-art">
        <span className="nx-pf-silver" aria-hidden="true" />
        <AgentFace ui={ui} snapshot={snapshot} member={m} />
      </div>
    </section>
  );
}
