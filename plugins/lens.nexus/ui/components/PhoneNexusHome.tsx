import { useState, type ReactNode } from "react";
import { Hash, Inbox, Plus, Settings } from "lucide-react";
import { PhoneCut, PhoneGroup, PhoneKey, PhoneRow, PhoneSign } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhonePage } from "@/ui/workbench/frame/PhonePage";
import { agentActivityLine, isLivePresence, remoteNodeOf, type NexusMember } from "../model";
import type { NexusUi } from "../runtime";
import type { NexusSnapshot } from "../store";
import { NeedsInputCard, unreadLabel, useLocalNode, useRecentConversations, useUnreadConversations } from "./DashboardActivity";
import { Avatar } from "./NexusDirectory";
import "./phoneNexus.css";

type Place = { id: string; label: string; Icon: typeof Hash; open(): void };

/** Nexus on the phone: what is there in five numbers, who is connected, and the way to its other pages. */
export function PhoneNexusHome({ ui, snapshot, agents, census, doorways, before, openAgents, openConnection, openSettings }: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  agents: readonly NexusMember[];
  census: readonly (Place & { value: ReactNode })[];
  doorways: readonly (Place & { sub: string; testId?: string })[];
  /** Notices, and signing in. */
  before: ReactNode;
  openAgents(): void; openConnection(): void; openSettings(): void;
}) {
  const [inbox, setInbox] = useState<Element | null>(null);
  const close = () => setInbox(null);
  usePhonePreview(inbox !== null, close);
  const { gateway, unread } = useUnreadConversations(ui, snapshot);
  const recent = useRecentConversations(ui, snapshot);
  const node = useLocalNode(ui, gateway ?? null);
  const connected = !!snapshot.status?.connected && !snapshot.gatewayOffline;
  const state = connected ? "Connected" : snapshot.loading ? "Connecting" : "Offline";
  const work = (member: NexusMember) => !connected ? "Offline" : member.currentWork?.trim() ? agentActivityLine(member) : isLivePresence(member.presence) ? "Available" : "Offline";
  return (
    <PhonePage title="Nexus" art="nerve"
      line={<button type="button" className="lens-phone-line" onClick={openConnection}>{[state, node].filter(Boolean).join(", ")}</button>}
      signs={<>
        <PhoneSign bare label={unread.length ? `Unread, ${unread.length}` : "Unread"} lit={unread.length > 0} aria-haspopup="dialog" onClick={event => setInbox(event.currentTarget)}><Inbox aria-hidden="true" /></PhoneSign>
        <PhoneSign bare label="Settings of Nexus" onClick={openSettings}><Settings aria-hidden="true" /></PhoneSign>
      </>}
      main={connected && snapshot.status?.writeAuthenticated && <PhoneKey large label="Launch an agent"
        onClick={() => ui.ctx.nav.openSurface("nexus", { view: "new-agent" }, { title: "Nexus" })}><Plus /></PhoneKey>}>
      <div data-testid="nexus-dashboard">
        {before}
        <nav className="phone-nexus-numbers" aria-label="Nexus at a glance">
          {census.map(({ id, label, value, open }) => <button key={id} type="button" onClick={open}><strong>{value}</strong>{label.toLowerCase()}</button>)}
        </nav>
        <NeedsInputCard ui={ui} snapshot={snapshot} />
        <PhoneGroup title="Connected agents" count={agents.length} />
        {agents.slice(0, agents.length > 6 ? 5 : 6).map(member => <PhoneRow key={`${member.agentId ?? "agent"}:${member.sessionId || member.name}`}
          lead={<Avatar m={member} snapshot={snapshot} />} title={member.name} line={work(member)}
          onPress={() => ui.openAgentSession(member.name, {
            agentId: member.agentId ?? "", sessionId: member.sessionId, ...(remoteNodeOf(member) ? { node: remoteNodeOf(member)! } : {}),
          })} />)}
        {agents.length > 0 ? <button type="button" className="lens-phone-all" onClick={openAgents}>Show all {agents.length}</button>
          : <p className="lens-phone-none">{snapshot.loading ? "They are being read." : "Nobody yet. The round key starts the first one."}</p>}
        {recent.length > 0 && <>
          <PhoneGroup title="Last conversations" />
          <PhoneCut items={recent} keep={({ mark }) => !!mark}>{({ key, label, member, facts, mark, open }) => <PhoneRow key={key}
            lead={member ? <Avatar m={member} snapshot={snapshot} /> : <Hash aria-hidden="true" />} title={label} line={facts.join(", ")} end={mark && unreadLabel(mark)} onPress={open} />}</PhoneCut>
        </>}
        <PhoneGroup title="More of Nexus" />
        {doorways.map(({ id, label, sub, Icon, testId, open }) => <PhoneRow key={id} data-testid={testId} lead={<Icon aria-hidden="true" />} title={label} line={sub} onPress={open} />)}
      </div>
      {inbox && <PhoneSheet label="Unread" from={inbox} onClose={close}>
        {unread.map(({ key, label, thread, mark, open }) => <PhoneRow key={key} lead={thread ? <Hash aria-hidden="true" /> : undefined} title={label}
          end={unreadLabel(mark)} onPress={() => { close(); open(); }} />)}
        {!unread.length && <p className="lens-phone-none">{gateway ? "You have read everything." : "Nexus is offline. Connect again to see what is unread."}</p>}
      </PhoneSheet>}
    </PhonePage>
  );
}
