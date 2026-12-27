// Removing an account: what it means first, then the agents move, then it goes. Nexus does each step, and
// nothing is removed on facts that are older than what the person has read.
import { useCallback, useEffect, useState } from "react";
import { FolderOpen } from "lucide-react";
import { FormField } from "@/ui/design/patterns/forms";
import { Button, Select } from "@/ui/design/primitives/controls";
import { formatLifecycleBytes } from "../agentLifecycle";
import { accountErrorText, sameHarness } from "../accountSignIn";
import { forgetAccount, type AccountRemoval, type AccountRemoved, type AccountView, type createNexusManagerClient } from "../nexusManagerApi";
import { joinNames } from "./managerShared";
import { Note, ProfileDialog } from "./profile/ProfileParts";

type Agent = AccountRemoval["agents"][number];
const isIn = (agents: readonly Agent[], { agentId }: Agent) => agents.some((one) => one.agentId === agentId);
type Done = Extract<AccountRemoved, { outcome: "removed" }> | "gone";

const where = (here: boolean) => (here ? "on this computer" : "on the computer that runs Nexus");
const REFUSED = {
  agents_attached: "An agent uses this account again. Nothing was removed.",
  own_account: "This is the computer’s own account. Nothing was removed.",
  only_copy_in_folder: "Nexus could not put aside what exists only with this account. Nothing was removed.",
  changed: "Something changed in the meantime, so nothing was removed. Read it again.",
} as const;

export function RemoveAccount({ account, accounts, client, nameOf, onChanged, onGone, onClose }: {
  account: AccountView;
  accounts: readonly AccountView[];
  client: ReturnType<typeof createNexusManagerClient>;
  nameOf: (agentId: string) => string | undefined;
  /** Agents run on another account now, or the account is gone. */
  onChanged: () => void;
  onGone: () => void;
  onClose: () => void;
}) {
  const [facts, setFacts] = useState<AccountRemoval | null>(null);
  const [unread, setUnread] = useState<string | null>(null);
  const [next, setNext] = useState("");
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  /** Those that have another account now. They may still run on this one. */
  const [moved, setMoved] = useState<readonly Agent[]>([]);
  const [done, setDone] = useState<Done | null>(null);
  const [showing, setShowing] = useState<string | null>(null);

  /** Without them nothing can be removed. */
  const read = useCallback(async () => {
    setFacts(null);
    setUnread(null);
    try {
      const found = await client.removalOf(account.id);
      setFacts(found);
      return found;
    } catch (error) {
      setUnread(accountErrorText(error, "Nexus can’t say right now which agents use this account."));
      return null;
    }
  }, [client, account.id]);
  useEffect(() => { void read(); }, [read]);

  const named = ({ agentId, name }: Agent) => name || nameOf(agentId) || "An agent without a name";
  const others = accounts.filter((one) => one.id !== account.id && one.status === "active" && sameHarness(one.harness, account.harness));

  const toMove = (facts?.agents ?? []).filter((agent) => !isIn(moved, agent));
  const running = toMove.filter((agent) => agent.running);
  /** Nexus removes nothing while an agent runs on it, so then the removal is a step of its own. */
  const inSteps = toMove.some((agent) => agent.running !== false);

  const finish = (result: Done) => {
    forgetAccount(account.id);
    setDone(result);
    onGone();
  };

  const waitFor = (names: readonly string[]) => names.length
    ? `${joinNames(names)} still ${names.length === 1 ? "runs" : "run"} on this account and must start again first. Nothing was removed. Press Remove once ${names.length === 1 ? "it has" : "they have"}.`
    : "An agent still runs on this account and must start again first. Nothing was removed. Press Remove once it has.";

  /** Moves everybody. False when somebody stayed. */
  const move = async (agents: readonly Agent[]) => {
    const now: Agent[] = [];
    for (const agent of agents) {
      try {
        await client.attachIdentityAccount(agent.agentId, next, true);
        now.push(agent);
      } catch (error) {
        setSaid(`${named(agent)} could not be moved and still uses this account. ${accountErrorText(error, "")} ${now.length ? `Already moved: ${joinNames(now.map(named))}. ` : ""}Nothing was removed.`.replace(/\s+/g, " "));
        if (now.length) { setMoved([...moved, ...now]); onChanged(); }
        await read();
        return false;
      }
    }
    setMoved([...moved, ...now]);
    onChanged();
    return true;
  };

  /** After a move only on facts read just now, and only while they still are what the person agreed to. */
  const removeNow = async (agreed: AccountRemoval, gone: readonly Agent[]) => {
    const fresh = gone.length ? await read() : agreed;
    if (!fresh) return setSaid("The agents were moved. Nothing was removed.");
    const running = fresh.agents.filter((agent) => agent.running && isIn(gone, agent));
    if (running.length) return setSaid(waitFor(running.map(named)));
    if (fresh.agents.some((agent) => !isIn(gone, agent))) return setSaid("Nexus still lists agents on this account. Nothing was removed.");
    if (!fresh.removable || fresh.onlyCopyInFolder !== agreed.onlyCopyInFolder) return setSaid(REFUSED.changed);
    const result = await client.removeAccount(account.id, fresh.revision);
    if (result.outcome === "removed") return finish(result);
    if (result.outcome === "unknown") {
      // It may have happened all the same: the list tells.
      const list = await client.listAccounts().catch(() => null);
      if (list?.providerAvailable && !list.accounts.some((one) => one.id === account.id)) return finish("gone");
      setSaid(`Nexus gave no clear answer. ${list?.providerAvailable ? "The account is still in its list." : "Lens can’t tell whether the account was removed."}`);
      await read();
      return;
    }
    if (result.outcome === "agents_running") {
      const after = await read();
      const told = result.agents.map(({ agentId, name }) => name || (agentId ? nameOf(agentId) : undefined));
      const sure = told.filter((name) => name !== undefined);
      setSaid(waitFor(sure.length && sure.length === told.length ? sure : after?.agents.filter((agent) => agent.running).map(named) ?? []));
      return;
    }
    // Somebody took an agent back: then it is to be moved again.
    if (result.outcome === "agents_attached") setMoved([]);
    setSaid(REFUSED[result.outcome]);
    await read();
  };

  const go = async (agreed: AccountRemoval) => {
    setBusy(true);
    setSaid(null);
    try {
      if (toMove.length && !(await move(toMove))) return;
      if (toMove.length && inSteps) {
        const fresh = await read();
        const still = fresh?.agents.filter((agent) => agent.running) ?? [];
        const names = (still.length ? still : running).map(named);
        setSaid(names.length ? waitFor(names) : "The agents were moved. Nexus does not say whether one still runs on this account. If so, it must start again before you press Remove.");
        return;
      }
      await removeNow(agreed, [...moved, ...toMove]);
    } catch (error) {
      setSaid(accountErrorText(error, "Nexus did not say whether the account was removed."));
      await read();
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    const result = done === "gone" ? null : done;
    return (
      <ProfileDialog title={result?.folderRemoved ? `${account.label} is removed` : `${account.label} is gone from the list`} onClose={onClose} testId="nexus-remove-account"
        footer={<>
          {result?.canShow ? <Button variant="outline" onClick={() => { setShowing(null); void client.showKept(account.id).catch((error) => setShowing(accountErrorText(error, "Lens can’t open the folder."))); }}>
            <FolderOpen size={14} aria-hidden="true" />Show what was kept
          </Button> : null}
          <Button variant="primary" onClick={onClose}>Close</Button>
        </>}>
        {result?.folderRemoved ? <p>Its own folder is gone too.</p>
          : <p>{result?.folderRemoved === false ? `Its own folder could not be deleted and is still ${where(result.onThisComputer)}.` : "Nexus did not say whether its own folder is gone too."}</p>}
        {result?.kept ? <p>Some conversations or settings existed only with this account. They were kept {where(result.onThisComputer)}.</p> : null}
        {showing ? <Note alert>{showing}</Note> : null}
      </ProfileDialog>
    );
  }

  const may = facts?.removable === true;
  return (
    <ProfileDialog title={`Remove ${account.label}?`} onClose={() => { if (!busy) onClose(); }} testId="nexus-remove-account"
      footer={<>
        <Button variant="outline" disabled={busy} onClick={onClose}>{facts && !may ? "Close" : "Cancel"}</Button>
        {unread ? <Button variant="outline" onClick={() => void read()}>Try again</Button> : null}
        {may ? <Button variant={inSteps ? "primary" : "destructive"} disabled={busy || (toMove.length > 0 && !next)} onClick={() => void go(facts)}>
          {busy ? inSteps ? "Moving…" : "Removing…" : !toMove.length ? "Remove" : !inSteps ? "Move and remove" : toMove.length === 1 ? "Move it" : "Move them"}
        </Button> : null}
      </>}>
      {said ? <Note alert>{said}</Note> : null}
      {unread ? <Note alert>{unread} Without that, nothing can be removed.</Note> : null}
      {!facts && !unread && !busy ? <Note>Asking Nexus what uses it…</Note> : null}
      {facts && !may ? <p>{facts.reason === "own_account" ? "This is the computer’s own account. You can sign it out or change it, but not remove it."
        : facts.reason === "signing_in" ? "Somebody is signing in to this account right now. Finish or cancel that first." : "Nexus does not allow removing this account now."}</p> : null}
      {facts && may ? <>
        {toMove.length ? <>
          <p>{joinNames(toMove.map(named))} {toMove.length === 1 ? "uses" : "use"} this account.</p>
          {inSteps ? <p>{running.length ? `${joinNames(running.map(named))} ${running.length === 1 ? "is" : "are"} running on it now.` : "Nexus does not say whether they are running now."} This takes two steps: first they move, and once every one that runs has started again, you can remove the account.</p> : null}
          {others.length ? <FormField className="nx-field" label={toMove.length === 1 ? "Afterwards it runs on" : "Afterwards they run on"}>
            <Select value={next} disabled={busy} onChange={(event) => setNext(event.currentTarget.value)}>
              <option value="">Choose an account</option>
              {others.map((one) => <option key={one.id} value={one.id}>{one.profileMode === "host_default" ? `This computer’s own login (${one.label})` : one.label}</option>)}
            </Select>
          </FormField> : <p>There is no other account they could run on. Add one first.</p>}
        </> : <p>{moved.length ? "Its agents were moved to another account." : "No agent uses this account."}</p>}
        <p>{facts.onlyCopyInFolder === false ? "Conversations and settings stay. All accounts share them."
          : facts.onlyCopyInFolder ? `Some conversations or settings exist only with this account. They will be kept ${where(facts.onThisComputer)}.`
            : `Nexus does not say whether something exists only with this account. If it does, it will be kept ${where(facts.onThisComputer)}.`}</p>
        <p>Its own folder goes too{facts.folderBytes === null ? ". Nexus does not say how large it is." : ` (${formatLifecycleBytes(facts.folderBytes)}).`}</p>
      </> : null}
    </ProfileDialog>
  );
}
