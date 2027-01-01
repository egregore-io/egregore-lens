import { useState, type ReactNode } from "react";
import { Ellipsis, KeyRound, Monitor, MonitorSmartphone, Network, Plus, Search } from "lucide-react";
import { PhoneFind, PhoneGroup, PhoneKey, PhoneRow, PhoneSections, PhoneSign } from "@/ui/design/patterns/phone";
import { OnOff } from "@/ui/design/patterns/settingRows";
import { PhoneArt } from "@/ui/design/DecoDrawing";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhoneTitle } from "@/ui/workbench/frame/phonePlaces";
import { PhonePageMain, usePhonePageName } from "@/ui/workbench/frame/PhonePage";
import type { useMachinesDevices } from "./useMachinesDevices";
import type { ProviderAccountRowModel } from "./providerManagementModel";
import type { useProviderManagement } from "./useProviderManagement";
import "./phoneNexusSettings.css";

/** The head of a Nexus page in Settings on the phone. */
export function PhoneSettingsHead({ title, line, signs, sections }: {
  title: string; line?: ReactNode; signs?: ReactNode;
  sections?: { value: string; choices: readonly { id: string; label: string; mark?: ReactNode }[]; onChange(id: string): void };
}) {
  usePhonePageName(title);
  return <>
    <PhoneTitle title={title} line={line} signs={signs} art={<PhoneArt name="nerve" />} />
    {sections && <PhoneSections label={`Parts of ${title}`} {...sections} />}
  </>;
}

/** When the account is full again, or why it can not be used. */
function accountLine({ providerLabel, stateKind, statusWord, windows, lowestPercentLeft }: ProviderAccountRowModel) {
  const tightest = windows.find(({ percentLeft }) => percentLeft === lowestPercentLeft);
  return [providerLabel, stateKind === "paused" || lowestPercentLeft === null ? statusWord.toLowerCase() : tightest?.resetPhrase].filter(Boolean).join(", ");
}

type Providers = ReturnType<typeof useProviderManagement>;
/** Every account with what is left of it. What needs the person stands first. */
export function PhoneProviders({ state, actions }: Providers) {
  const { model, busyKey } = state;
  const [finds, setFinds] = useState(false);
  const [more, setMore] = useState<Element | null>(null);
  const closeMore = () => setMore(null);
  usePhonePreview(more !== null, closeMore);
  const leave = () => { setFinds(false); actions.setSearch(""); };
  usePhonePreview(finds, leave);
  const waiting = new Set(model.needsYou.map(({ id }) => id));
  const shown = [...model.filteredAccounts].sort((a, b) => Number(waiting.has(b.id)) - Number(waiting.has(a.id)));
  const count = `${model.totalCount} ${model.totalCount === 1 ? "account" : "accounts"}`;
  const say = model.needsYou.length ? `${model.needsYou.length} ${model.needsYou.length === 1 ? "needs" : "need"} you` : model.hero.kind === "tight" ? "one is nearly empty" : "plenty left";
  const run = (label: string, act: () => void, disabled = false) => <PhoneRow title={label} aria-disabled={disabled || undefined} onPress={() => { if (disabled) return; closeMore(); act(); }} />;
  return <>
    <PhoneSettingsHead title="Provider Management" line={!state.loading && !state.unavailable && model.totalCount > 0 && `${count}, ${say}`} signs={<>
      <PhoneSign bare label="Find an account or agent" lit={finds} onClick={() => setFinds(true)}><Search aria-hidden="true" /></PhoneSign>
      <PhoneSign bare label="More" aria-haspopup="dialog" onClick={event => setMore(event.currentTarget)}><Ellipsis aria-hidden="true" /></PhoneSign>
    </>} />
    {finds && <PhoneFind label="Find an account or agent" value={state.search} onChange={actions.setSearch} onClose={leave} />}
    {shown.map(account => <PhoneRow key={account.id} className="phone-account" data-waits={waiting.has(account.id) || undefined} data-tone={account.tone}
      title={account.label} line={<>{accountLine(account)}<i style={{ inlineSize: `${account.lowestPercentLeft ?? 0}%` }} /></>}
      end={account.lowestPercentLeft === null ? undefined : `${account.lowestPercentLeft} %`} onPress={() => actions.openAccount(account.id)} />)}
    {!shown.length && !state.loading && !state.unavailable && <p className="lens-phone-none">{state.search ? "Nothing found." : "No account yet. The round key adds the first one."}</p>}
    <PhonePageMain><PhoneKey large label="Add a provider" onClick={() => actions.openAddSheet(null)}><Plus /></PhoneKey></PhonePageMain>
    {more && <PhoneSheet label="Accounts" from={more} onClose={closeMore}>
      {run(busyKey === "check:all" ? "Checking accounts…" : "Check all accounts now", () => void actions.refreshAllUsage(), busyKey !== null)}
      {run("What the Workspace shows, and warnings", actions.openRailSheet)}
      {run("Requests and rules", () => actions.openTrafficSheet(null))}
    </PhoneSheet>}
  </>;
}

type Machines = ReturnType<typeof useMachinesDevices>;
/** This computer, the way in, and everything that is connected to it. */
export function PhoneMachines({ state, actions }: Machines) {
  const { model } = state;
  const [finds, setFinds] = useState(false);
  const leave = () => { setFinds(false); actions.setSearch(""); };
  usePhonePreview(finds, leave);
  const { thisComputer, wayIn } = model;
  const agents = thisComputer.localAgentCount;
  return <>
    <PhoneSettingsHead title="Machines and Devices" line={model.statusSummary} signs={
      <PhoneSign bare label="Find a machine or device" lit={finds} onClick={() => setFinds(true)}><Search aria-hidden="true" /></PhoneSign>} />
    {finds && <PhoneFind label="Find a machine or device" value={state.search} onChange={actions.setSearch} onClose={leave} />}
    {model.pendingRequests.map(request => <PhoneRow key={request.enrollmentId} className="phone-machine" data-waits="" lead={<MonitorSmartphone aria-hidden="true" />}
      title={request.label} line="Asks to connect" end={request.whenLabel} onPress={() => actions.openItem(`req:${request.enrollmentId}`)} />)}
    <PhoneRow className="phone-machine" lead={<Monitor aria-hidden="true" />} title={thisComputer.name} line={`This computer, ${agents} ${agents === 1 ? "agent" : "agents"}`} onPress={() => actions.openItem("me")} />
    <PhoneRow className="phone-machine lens-set" lead={<Network aria-hidden="true" />} title="Phones and browsers" line={wayIn.wayName} onPress={() => actions.openItem("door")}
      end={<OnOff label="Phones and browsers may connect" value={wayIn.enabled} disabled={state.busyKey !== null || model.gatewayRequired} onChange={next => void actions.toggleWayIn(next)} />} />
    {model.filteredDevices.length > 0 && <PhoneGroup title="Devices" count={model.filteredDevices.length} />}
    {model.filteredDevices.map(device => <PhoneRow key={device.id} className="phone-machine" lead={<MonitorSmartphone aria-hidden="true" />} title={device.label}
      line={device.online ? "Connected" : `Last used ${device.seenLabel}`} onPress={() => actions.openItem(`dev:${device.id}`)} />)}
    {model.filteredMachines.length > 0 && <PhoneGroup title="Linked computers" count={model.filteredMachines.length} />}
    {model.filteredMachines.map(machine => <PhoneRow key={machine.id} className="phone-machine" lead={<Monitor aria-hidden="true" />} title={machine.node}
      line={[machine.mine ? "Yours" : machine.ownerName && `${machine.ownerName}’s`, machine.connected ? "connected" : machine.sinceLabel ?? "can’t be reached"].filter(Boolean).join(", ")}
      end={machine.queuedDmCount > 0 && `${machine.queuedDmCount} ${machine.queuedDmCount === 1 ? "waits" : "wait"}`} onPress={() => actions.openItem(`machine:${machine.node}`)} />)}
    <PhoneGroup title="You" />
    <PhoneRow className="phone-machine" lead={<KeyRound aria-hidden="true" />} title="How you sign in" line="Your passkeys" onPress={() => actions.openItem("you")} />
    {model.removedDevices.length > 0 && <button type="button" className="lens-phone-all" onClick={actions.openRemoved}>Removed devices {model.removedDevices.length}</button>}
    {!model.gatewayRequired && <PhonePageMain><PhoneKey large label="Add a machine or device" onClick={() => actions.openAdd(null)}><Plus /></PhoneKey></PhonePageMain>}
  </>;
}
