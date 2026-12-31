import { Swaps } from "@/ui/design/motion/Swaps";
import { useState, type ReactNode } from "react";
import { ArrowLeft, Check, Gauge, Search } from "lucide-react";
import type { ReachableAgent } from "@/stores/workbench/agentReach";
import { IconButton, Identicon, Input } from "@/ui/design/primitives";
import { waitsSince } from "../NeedsYouCard";
import type { Notice } from "./notices";
import type { Waiting } from "./useWaitingForPerson";

export function FaceHead({ title, back, children }: { title: string; back(): void; children?: ReactNode }) {
  return <header>
    <IconButton variant="ghost" size="icon-sm" aria-label="Back" title="Back" onClick={back}><ArrowLeft aria-hidden="true" /></IconButton>
    <h2>{title}</h2>
    {children}
  </header>;
}

const clock = (at: number) => {
  const time = new Date(at);
  return time.toDateString() === new Date().toDateString()
    ? time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : time.toLocaleDateString([], { day: "numeric", month: "short" });
};

const Rows = ({ label, children }: { label: string; children: ReactNode }) => <ul className="lens-access-rows" aria-label={label}>{children}</ul>;

export function WaitingList({ waiting, choose }: { waiting: readonly Waiting[]; choose(key: string): void }) {
  if (!waiting.length) return <p className="lens-access-none" role="status">Nothing needs you.</p>;
  const now = Date.now();
  return <Rows label="Needs you">
    {waiting.map(({ key, who, seed, title, why, since, request }) => <li key={key}>
      <button type="button" className="lens-access-row" data-two="" title={waitsSince(since, now)} onClick={() => choose(key)}>
        <Identicon seed={seed} /><b>{title}</b><time>{clock(since)}</time>
        <span>{why || (request ? `${who} has stopped until you answer` : who ? `${who} did not say why` : "No reason was given")}</span>
      </button>
    </li>)}
  </Rows>;
}

/** Each leads to its chat, or is ticked off without reading it. */
export function NoticeList({ notices, choose, tick }: { notices: readonly Notice[]; choose(notice: Notice): void; tick(notice: Notice): void }) {
  if (!notices.length) return <p className="lens-access-none" role="status">Nothing new.</p>;
  return <Rows label="Notifications">
    {notices.map((notice) => <li key={notice.key} className="lens-access-notice">
      <button type="button" className="lens-access-row" title={notice.text} onClick={() => choose(notice)}>
        {notice.seed ? <Identicon seed={notice.seed} /> : <span className="lens-access-sign" aria-hidden="true"><Gauge /></span>}
        <span>{notice.name && <b>{notice.name}</b>} {notice.text}</span><time>{clock(notice.at)}</time>
      </button>
      <IconButton variant="ghost" size="icon-sm" aria-label={`Mark as read: ${notice.name ?? notice.text}`} title="Mark as read" onClick={() => tick(notice)}><Check aria-hidden="true" /></IconButton>
    </li>)}
  </Rows>;
}

/** Everybody one can write to, those at work first. */
export function AgentPicker({ agents, choose }: { agents: readonly ReachableAgent[]; choose(key: string): void }) {
  const [wanted, setWanted] = useState("");
  const words = wanted.trim().toLowerCase();
  const found = words ? agents.filter(({ name }) => name.toLowerCase().includes(words)) : agents;
  return <>
    <form className="lens-access-find" role="search" onSubmit={(event) => { event.preventDefault(); if (found[0]) choose(found[0].key); }}>
      <Search aria-hidden="true" />
      <Input autoFocus aria-label="Find an agent" placeholder="Find an agent" autoComplete="off" value={wanted} onChange={(event) => setWanted(event.target.value)} />
    </form>
    <div className="lens-access-everybody">
      {found.length ? <Rows label="Agents">
        {found.map(({ key, name, seed, state, offline }) => <li key={key}>
          <button type="button" className="lens-access-row" data-away={offline || undefined} onClick={() => choose(key)}>
            <Identicon seed={seed} /><b>{name}</b><time><Swaps name={state} way="flies">{state}</Swaps></time>
          </button>
        </li>)}
      </Rows> : <p className="lens-access-none" role="status">Nobody with that name.</p>}
    </div>
  </>;
}
