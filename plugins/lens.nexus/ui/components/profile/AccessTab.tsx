// Access: the approval settings Nexus can change, then the restrictions the
// harness enforces, read-only. Tool grants live on the Tools tab.
import { useEffect, useState } from "react";
import { ArrowUpRight, Folder } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { useRoleAgentDriver } from "@/stores/roles";
import { fallbackAccessSummary, readAccessSummary, type AccessSummary } from "../../agentProfileModel";
import { harnessKind, remoteNodeOf, type NexusMember } from "../../model";
import type { NexusUi } from "../../runtime";
import type { NexusSnapshot } from "../../store";
import { useAgentAutoApprove, type AutoApproveScope } from "../AgentAutoApprove";
import { Switch } from "../kit";
import type { ProfileSession } from "./profileSession";
import { ConfirmDialog, Heading, Note, Pair, Row, Unreported } from "./ProfileParts";

function AutoApprove({ ui, scope, name }: { ui: NexusUi; scope: AutoApproveScope; name: string }) {
  const { setting, busy, issue, set } = useAgentAutoApprove(ui.ctx, scope);
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Pair label="Auto-approve requests">
        {setting ? (
          <Switch
            checked={setting.enabled}
            label="Auto-approve requests"
            disabled={busy}
            onChange={(next) => (next ? setAsking(true) : set(false))}
          />
        ) : issue ? <Unreported>{issue.kind === "unsupported" ? issue.text : "Unavailable"}</Unreported> : "Checking…"}
      </Pair>
      {issue && issue.kind !== "unsupported" ? <Note alert>{issue.text}.</Note> : null}
      <Note>Applies only to {name}’s permission requests. It grants no tools.</Note>
      {asking ? (
        <ConfirmDialog
          title={`Auto-approve for ${name}?`}
          body={`${name}’s permission requests will be approved without asking you. The restrictions below still apply.`}
          confirm="Turn on"
          onConfirm={() => {
            set(true);
            setAsking(false);
          }}
          onClose={() => setAsking(false)}
        />
      ) : null}
    </>
  );
}

export function AccessTab({
  ui,
  snapshot,
  member: m,
  session,
  onTools,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  member: NexusMember;
  session: ProfileSession;
  onTools: () => void;
}) {
  const driver = useRoleAgentDriver();
  const agentId = m.agentId ?? "";
  const harness = harnessKind(m.agent);
  const cwd = session.runtime?.cwd ?? null;
  const key = `${agentId}|${harness}|${cwd ?? ""}`;
  const [read, setRead] = useState<Readonly<{ key: string; access: AccessSummary }> | null>(null);
  useEffect(() => {
    let live = true;
    readAccessSummary(driver, { agentId, harness, cwd }, { cwd })
      .catch(() => fallbackAccessSummary({ cwd }))
      .then((access) => live && setRead({ key, access }));
    return () => {
      live = false;
    };
  }, [driver, agentId, harness, cwd, key]);
  const access = read?.key === key ? read.access : null;
  const node = remoteNodeOf(m);
  const gatewayUrl = snapshot.status?.gatewayUrl;
  const missing = <Unreported>Not available yet</Unreported>;
  const list = (items: readonly string[]) => items.join(", ") || "None";
  return (
    <div data-testid="nexus-profile-access">
      <Heading>Session settings</Heading>
      <Pair label="Approval mode">
        {access?.mode ? <span title={access.mode.flag ?? undefined}>{access.mode.value}</span> : access ? missing : "Reading…"}
      </Pair>
      <Pair label="Reasoning effort">{session.model.effortLabel ?? <Unreported />}</Pair>
      {gatewayUrl && agentId && m.sessionId && !snapshot.gatewayOffline ? (
        <AutoApprove ui={ui} name={m.name} scope={{ gatewayUrl, agentId, sessionId: m.sessionId, ...(node ? { node } : {}) }} />
      ) : (
        <Pair label="Auto-approve requests"><Unreported>Unknown while offline</Unreported></Pair>
      )}
      <Heading extra={<span className="nx-pf-tag">Read only</span>}>Folders</Heading>
      {access?.folders.map((f) => (
        <Row key={f.path} icon={<Folder size={16} />} title={<code>{f.path}</code>} detail={[f.kind, f.mode === "r" ? "read only" : null, f.note].filter(Boolean).join(" · ")} />
      ))}
      {!access ? <Note>Reading access…</Note> : access.folders.length ? null : <Note>No working folder reported for this session.</Note>}
      {access?.notice ? <Note>{access.notice}</Note> : null}
      <Heading extra={<span className="nx-pf-tag">Read only</span>}>Permissions</Heading>
      <Note>These come from the harness and are separate from Hub grants.</Note>
      {access ? (
        <>
          <Pair label="Network and web">{access.network ? <span title={access.network[0]?.note}>{list(access.network.map((n) => n.name))}</span> : missing}</Pair>
          <Pair label="Hooks">
            {access.hooks ? (
              <span title={access.hooks.nexus.join(", ")}>
                {[access.hooks.nexus.length ? `Nexus · ${access.hooks.nexus.length}` : null, ...access.hooks.own].filter(Boolean).join(", ")}
              </span>
            ) : missing}
          </Pair>
          <Pair label="Plugins">{access.plugins ? list(access.plugins) : missing}</Pair>
          <Pair label="Allow and deny">
            {access.rules ? list([...access.rules.allow.map((r) => `Allow ${r}`), ...access.rules.deny.map((r) => `Deny ${r}`)]) : missing}
          </Pair>
        </>
      ) : null}
      <Button variant="outline" className="nx-pf-wide" onClick={onTools}>
        Manage Hub grants
        <ArrowUpRight size={15} aria-hidden="true" />
      </Button>
    </div>
  );
}
