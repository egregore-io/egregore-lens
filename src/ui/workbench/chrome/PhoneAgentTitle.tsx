import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Folder, Inbox, Info, PanelsTopLeft, X } from "lucide-react";
import { usePhonePreview } from "@/lib/phoneHistory";
import { PhonePill } from "@/ui/design/patterns/phone";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { PhoneTitleSlot } from "../frame/phoneTitleSlot";
import type { PhoneAgentSwitcher, SurfaceHeaderIdentity, SurfaceHeaderItem } from "../frame/surfaceHeader";
import { SWITCHER_RISE, useHeaderSwipe } from "./phoneHeaderSwipe";
import { PhoneNotificationOptIn } from "@/ui/features/notifications/phoneWebPush";

const PHONE_STATUS_RENAMES: Record<string, string> = {
  held: "Paused",
  "status unknown": "Status unavailable",
  working: "Working",
  idle: "Quiet",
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

export function PhoneAgentTitle({ agent, surfaceId, title, identity, items, brief, files, tabs }: {
  agent: NonNullable<SurfaceHeaderIdentity["phoneAgent"]>;
  surfaceId: string; title: string; identity: SurfaceHeaderIdentity;
  items?: readonly SurfaceHeaderItem[];
  brief?: () => void; files(): void; tabs(): void;
}) {
  const [sheet, setSheet] = useState<"settings" | "switcher" | null>(null);
  const open = sheet === "settings";
  // Opened by a tap on the name it opens out of it; a swipe lets it come from below.
  const from = useRef<Element | null>(null);
  const show = (next: "settings" | "switcher", event?: { currentTarget: Element }) => {
    from.current = event?.currentTarget ?? null;
    setSheet(next);
  };
  const showRef = useRef(show);
  showRef.current = show;
  const [seat, setSeat] = useState<HTMLElement | null>(null);
  const [stopping, setStopping] = useState(false);
  const switcher = agent.switcher;
  const seen = switcher?.seen;
  useEffect(() => { seen?.(); }, [seen]);
  const follow = useSwitcherFollow(() => showRef.current("switcher"));
  const swipe = useHeaderSwipe(follow);
  const hasSwitcher = !!switcher;
  const controls = useMemo(() => ({
    open: (event?: { currentTarget: Element }) => showRef.current("settings", event),
    close: () => { setSheet(null); setStopping(false); },
    target: open ? seat : null,
    ...(hasSwitcher ? { switcher: { open: (event?: { currentTarget: Element }) => showRef.current("switcher", event), swipe } } : {}),
  }), [open, seat, hasSwitcher, swipe]);
  usePhonePreview(sheet !== null, controls.close);
  function run(action?: () => void) { controls.close(); action?.(); }
  const switcherControls = useMemo(() => ({
    close: () => setSheet(null),
    settings: () => setSheet("settings"),
  }), []);
  return <>
    <PhoneTitleSlot surfaceId={surfaceId} title={title} mark={identity.mark} agent={controls} />
    {switcher ?
      <PhonePill className="lens-phone-identity" data-agent-switch="" aria-haspopup="dialog" mark={identity.mark} title={title}
        aria-label={"Switch agent: " + title} onClick={controls.switcher!.open} {...swipe} /> :
      <PhonePill className="lens-phone-identity" mark={identity.mark} title={title}
        aria-label={"Agent settings: " + title} onClick={controls.open} />}
    {open && <PhoneSheet from={from.current} label={title} subtitle={formatPhoneAgentSubtitle(agent.subtitle)} mark={identity.mark} onClose={controls.close}>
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
        <PhoneNotificationOptIn />
      </div>
    </PhoneSheet>}
    {switcher && sheet === "switcher" &&
      <PhoneSheet from={from.current} label="Switch agent" subtitle={switcher.subtitle} onClose={controls.close}>
        {switcher.render(switcherControls)}
      </PhoneSheet>}
    {switcher && follow.state && <SwitcherFollow follow={follow} switcher={switcher} />}
  </>;
}

const NO_CONTROLS = { close() {}, settings() {} };
const SETTLE_MS = 180;

type Follow = ReturnType<typeof useSwitcherFollow>;

/** The sheet tracks the finger while the header is swiped up, then opens or
 * springs back. Painted through refs, never one render per move. */
function useSwitcherFollow(opened: () => void) {
  const [state, setState] = useState<"drag" | "settle" | null>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const travel = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const latest = useRef(opened);
  latest.current = opened;
  useEffect(() => () => clearTimeout(timer.current), []);
  const paint = () => {
    const node = sheet.current;
    if (!node) return;
    const height = node.offsetHeight || window.innerHeight;
    const shown = Math.min(height, travel.current * SWITCHER_RISE);
    node.style.setProperty("--sheet-drag", `${height - shown}px`);
    if (backdrop.current) backdrop.current.style.opacity = String(height ? shown / height : 0);
  };
  return {
    state, sheet, backdrop, paint,
    start() {
      clearTimeout(timer.current);
      // A re-grab during the 180 ms settle must not inherit its transition.
      sheet.current?.removeAttribute("data-settle");
      travel.current = 0;
      setState("drag");
    },
    move(next: number) {
      travel.current = next;
      paint();
    },
    end(open: boolean) {
      const node = sheet.current;
      setState("settle");
      if (node) {
        node.setAttribute("data-settle", "");
        node.style.setProperty("--sheet-drag", open ? "0px" : "100%");
      }
      if (backdrop.current) backdrop.current.style.opacity = open ? "1" : "0";
      timer.current = setTimeout(() => {
        setState(null);
        if (open) latest.current();
      }, SETTLE_MS);
    },
  };
}

function SwitcherFollow({ follow, switcher }: { follow: Follow; switcher: PhoneAgentSwitcher }) {
  const theme = useThemeScopeProps();
  // The first move can land before this mounts.
  useLayoutEffect(() => { follow.paint(); }, []);
  return createPortal(
    <div className="lens-phone-switch-follow" aria-hidden="true" {...theme}>
      <div ref={follow.backdrop} className="lens-phone-sheet-overlay" style={{ opacity: 0 }} />
      <div ref={follow.sheet} className="lens-phone-sheet" style={{ "--sheet-drag": "100%" } as CSSProperties}>
        <div className="lens-phone-sheet-grip" />
        <div className="lens-phone-sheet-head">
          <div><h2>Switch agent</h2>{switcher.subtitle && <small>{switcher.subtitle}</small>}</div>
          <button type="button" tabIndex={-1}><X size={18} /></button>
        </div>
        {switcher.render(NO_CONTROLS)}
      </div>
    </div>,
    document.body,
  );
}
