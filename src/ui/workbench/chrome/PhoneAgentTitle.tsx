import { useMemo, useState } from "react";
import { ArrowRight, Folder, Inbox, Info, PanelsTopLeft } from "lucide-react";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { PhoneTitleSlot } from "../frame/phoneTitleSlot";
import type { SurfaceHeaderIdentity, SurfaceHeaderItem } from "../frame/surfaceHeader";

const PHONE_STATUS_RENAMES: Record<string, string> = {
  held: "Paused",
  "status unknown": "Status unavailable",
  working: "Working",
  idle: "Idle",
  "waiting on you": "Waiting on you",
  offline: "Offline",
  unreachable: "Unreachable",
};

export function formatPhoneAgentSubtitle(subtitle: string): string {
  return subtitle
    .split("·")
    .map((part) => {
      const trimmed = part.trim();
      if (!trimmed) return "";
      return PHONE_STATUS_RENAMES[trimmed.toLowerCase()] ?? trimmed;
    })
    .filter(Boolean)
    .join(" · ");
}

export function PhoneAgentTitle({ agent, surfaceId, title, identity, items, brief, files, tabs, forward }: {
  agent: NonNullable<SurfaceHeaderIdentity["phoneAgent"]>;
  surfaceId: string; title: string; identity: SurfaceHeaderIdentity;
  items?: readonly SurfaceHeaderItem[];
  brief?: () => void; files(): void; tabs(): void; forward?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [seat, setSeat] = useState<HTMLElement | null>(null);
  const [stopping, setStopping] = useState(false);
  const controls = useMemo(() => ({
    open: () => setOpen(true),
    close: () => { setOpen(false); setStopping(false); },
    target: open ? seat : null,
  }), [open, seat]);
  usePhonePreview(open, controls.close);
  function run(action?: () => void) { controls.close(); action?.(); }
  return <>
    <PhoneTitleSlot surfaceId={surfaceId} title={title} mark={identity.mark} agent={controls} />
    <button className="lens-phone-identity" aria-label={"Agent settings: " + title} onClick={controls.open}>
      {identity.mark}<strong>{title}</strong>
    </button>
    <button aria-label="Forward" disabled={!forward} onClick={forward}><ArrowRight /></button>
    {open && <PhoneSheet label={title} subtitle={formatPhoneAgentSubtitle(agent.subtitle)} mark={identity.mark} onClose={controls.close}>
      <div className="lens-agent-settings">
        {agent.settings}
        <div ref={setSeat} />
        {agent.inbox && <button className="lens-agent-row" onClick={() => run(agent.inbox)}><Inbox />Inbox</button>}
        {brief ? <button className="lens-agent-row" onClick={() => run(brief)}><Info />Agent details</button>
          : identity.card && <details><summary className="lens-agent-row"><Info />Agent details</summary>{identity.card}</details>}
        <button className="lens-agent-row" onClick={() => run(files)}><Folder />Files</button>
        <button className="lens-agent-row" onClick={() => run(tabs)}><PanelsTopLeft />Open tabs</button>
        {items?.filter(item => item.onSelect && item.id !== "kill-agent").map(item =>
          item.id === "stop-agent" && stopping ?
            <div className="lens-agent-row" key={item.id}>
              <button onClick={() => setStopping(false)}>Cancel</button>
              <button disabled={!!item.disabled} onClick={() => run(item.onSelect)}>Confirm stop</button>
            </div> :
            <button key={item.id} className="lens-agent-row" disabled={!!item.disabled} onClick={() => {
              if (item.id === "stop-agent") setStopping(true);
              else run(item.onSelect);
            }}>{item.icon}{item.label}</button>)}
      </div>
    </PhoneSheet>}
  </>;
}
