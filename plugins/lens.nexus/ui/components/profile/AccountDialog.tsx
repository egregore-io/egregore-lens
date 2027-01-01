// Switch, attach, detach or add the agent's account. Only this harness's
// accounts are offered, and a change shows as made only once Nexus says so.
import { useEffect, useMemo, useState } from "react";
import { CircleUserRound, Plus } from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { LineDrawing } from "@/ui/design/primitives/display/LineDrawing";
import type { NexusUi } from "../../runtime";
import { harnessLabel, type NexusMember } from "../../model";
import { ACCOUNTS_CHANGED, afterDetaching, createNexusManagerClient, type AccountView } from "../../nexusManagerApi";
import { accountErrorText, signInHostFromUi } from "../../accountSignIn";
import { AccountSignInDialog } from "../AccountSignIn";
import { accountMeterLabel } from "../NexusUsageStrip";
import type { AgentAccounts } from "../agentShared";
import { ChoiceRow, ConfirmDialog, Note, ProfileDialog } from "./ProfileParts";

export function AccountDialog({
  ui,
  member,
  harness,
  accounts: { accounts, current, reload },
  onChanged,
  onClose,
}: {
  ui: NexusUi;
  member: NexusMember;
  harness: string;
  accounts: AgentAccounts;
  onChanged: () => void;
  onClose: () => void;
}) {
  const client = useMemo(() => createNexusManagerClient(ui.ctx.backend, { waitForLocalSource: () => typeof ui.waitForLocalAgentSource === "function" ? ui.waitForLocalAgentSource(null, null) : Promise.resolve("remote" as const) }), [ui]);
  const host = useMemo(() => signInHostFromUi(ui), [ui]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [detaching, setDetaching] = useState(false);
  const agentId = member.agentId ?? "";
  useEffect(reload, [reload]);
  const run = async (task: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await task();
      window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
      onChanged();
      onClose();
    } catch (cause) {
      setError(accountErrorText(cause, "Nexus did not change the account. Try again."));
      setDetaching(false);
    } finally {
      setBusy(false);
    }
  };
  if (adding && host)
    return (
      <AccountSignInDialog
        host={host}
        target={{ harness, preselectedAgentId: agentId }}
        onAssigned={(ids) => { if (ids.includes(agentId)) onChanged(); }}
        onClose={onClose}
      />
    );
  if (detaching && current)
    return (
      <ConfirmDialog
        title="Detach account?"
        body={afterDetaching(member.name)}
        confirm={busy ? "Detaching…" : "Detach"}
        takesAway
        busy={busy}
        onConfirm={() => void run(() => client.detachIdentityAccount(agentId, harness))}
        onClose={() => setDetaching(false)}
      />
    );
  const attach = (a: AccountView) => void run(() => client.attachIdentityAccount(agentId, a.id, true));
  return (
    <ProfileDialog
      title="Switch account"
      onClose={onClose}
      testId="nexus-profile-accounts"
      note={<>{harnessLabel(member.agent)} accounts. A change applies when {member.name} next starts.</>}
      drawing={<LineDrawing name="watcher" />}
      footer={
        <>
          {current ? (
            <Button variant="ghost" data-side="start" disabled={busy} onClick={() => setDetaching(true)}>Detach</Button>
          ) : null}
          <Button variant="outline" disabled={busy || !host} onClick={() => setAdding(true)}>
            <Plus size={15} aria-hidden="true" />
            Add account
          </Button>
        </>
      }
    >
      {accounts === undefined ? <Note>Checking accounts…</Note> : null}
      {accounts === null ? <Note>Accounts are unavailable. Each harness can still use its own sign-in.</Note> : null}
      {accounts?.length === 0 ? <Note>No {harnessLabel(member.agent)} accounts yet.</Note> : null}
      {accounts?.length ? <div className="lens-dialog-rows">{accounts.map((a) => (
        <ChoiceRow
          key={a.id}
          icon={<CircleUserRound size={17} />}
          title={accountMeterLabel(a, true)}
          detail={a.status === "active" ? undefined : "Needs attention in Nexus Manager"}
          end={a.id === current?.id ? "Attached" : "Attach"}
          chosen={a.id === current?.id}
          disabled={busy}
          onClick={a.id === current?.id ? undefined : () => attach(a)}
        />
      ))}</div> : null}
      {error ? <Note alert>{error}</Note> : null}
    </ProfileDialog>
  );
}
