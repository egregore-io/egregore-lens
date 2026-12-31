// The button in the lower right corner of a window: what needs the person,
// the notifications that count, and a few words to an agent, without leaving
// what one is doing. It is there only while there is a reason for it, and it
// takes the shape of what it is needed for.
import { NewsRings } from "@/ui/design/motion/Rings";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent } from "react";
import { AppWindow, Bell, BookOpen, ChevronDown, ChevronRight, PanelRight, Settings, Globe, Inbox, LayoutTemplate, Pin, Users, X, type LucideIcon } from "lucide-react";
import type { LayoutPort } from "@/ports";
import type { WaitingAgentRequest } from "@/ports/attention";
import { useUsage } from "@/ports/usage/UsagePort";
import { useAgentReach, type AgentReach, type DockedChatContext, type ReachableAgent } from "@/stores/workbench/agentReach";
import { isChatOf, leaveChatPlace, openChatAtPlace, provideChatOrigin, readChatPlace, settleChatPlace, subscribeChatPlace } from "@/stores/workbench/chatPlace";
import { useLayoutPort } from "@/stores/workbench/layout";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { Button, IconButton, Identicon } from "@/ui/design/primitives";
import { listRegisteredProjectIntegrations, SubjectDiscussionProvider, useHeldControlPressGuard } from "@/ui/extensions/host";
import { isChatSurface } from "@/ui/features/chat/lastChatTarget";
import { useSurfaceHeaderDeclaration } from "@/ui/workbench/frame/surfaceHeader";
import { currentWindowId, getOsWindows, subscribeOsWindows } from "@/stores/workbench/windows/osWindows";
import { bindFloatingEscapeDismissal } from "@/ui/workbench/overlays/escapeCoordinator";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { useWorkbenchViewSlotLocks } from "@/stores/workbench/layout/viewSlotLocks";
import { useRailShell } from "@/stores/workbench/railShell";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import {
  useSurfaceRightState,
  useWholeScreenSlotsStore,
  useWholeScreenSurface,
} from "@/ui/workbench/wholeScreen";
import { activeWorkbenchViewIdFromSnapshot } from "@/ui/workbench/routing";
import { chatBehind, coversChat, lookedAtWords, inSight, surfaceInFront, titleInFront, type InFront } from "@/ui/workbench/surfaces/coveredChat";
import { AgentRequestCard, NeedsYouCard } from "../NeedsYouCard";
import { NeedDiscussions } from "../ProjectMatters";
import { officialProjectIntegration } from "../projectDependencyState";
import { proxyView } from "../usage/usagePresentation";
import { useWhatIsShown } from "@/ui/workbench/frame/shownHere";
import { useProjectActionItems } from "../useProjectActionItems";
import type { NeedsYouNotice } from "../useNeedsYouQueue";
import { Fan, type FanKey } from "./Fan";
import { AgentPicker, FaceHead, NoticeList, WaitingList } from "./lists";
import { nearlyUsedUp, useNotices, type Notice } from "./notices";
import { TurningOutline } from "./TurningOutline";
import { useCornerRoom } from "./useCornerRoom";
import { useMorph } from "./useMorph";
import { useStepsBack } from "./useStepsBack";
import { lineFor, useWaitingForPerson, type Waiting } from "./useWaitingForPerson";
import "./easeOfAccess.css";

type Face =
  | { at: "fan" | "need" | "news" | "team" }
  | { at: "card" | "come"; key: string }
  | { at: "talk"; agent: string }
  | { at: "answer"; notice: Notice };

/** A line that came by itself goes again by itself. */
const PASSES_MS = 10_000;
/** The fan and a chat without words go back to the button when they are not looked at. */
const FOLDS_MS = 30_000;
const PINNED = "lens.access.pinned-agent";
const NOBODY: readonly ReachableAgent[] = Object.freeze([]);
const NO_LIMITS: readonly Notice[] = Object.freeze([]);
const NAMES: Partial<Record<Face["at"], string>> = { need: "Needs you", card: "Needs you", come: "Needs you", news: "Notifications", answer: "Notifications", team: "Agents" };
const ICONS: Partial<Record<SurfaceInstance["kind"], LucideIcon>> = { mockups: LayoutTemplate, browser: Globe, files: BookOpen, "tool-detail": BookOpen };

const textParam = (surface: SurfaceInstance | null, name: string) => {
  const value = surface?.params?.[name] ?? surface?.chatBinding?.target[name];
  return typeof value === "string" ? value : "";
};

/** Whether this is the chat with that agent. */
const isWith = (chat: SurfaceInstance, { agentId, name }: Readonly<{ agentId?: string | null; name?: string | null }>) => {
  const id = textParam(chat, "agentId");
  return agentId && id ? agentId === id : textParam(chat, "target") === name;
};

const oneLine = (text: string) => text.replace(/\s+/g, " ").slice(0, 300);

function readPinned() {
  try {
    return localStorage.getItem(PINNED);
  } catch {
    return null;
  }
}

type Props = {
  requests: readonly WaitingAgentRequest[];
  /** A window beside the main one asks no provider for its allowances. */
  popout?: boolean;
};

export function EaseOfAccess(props: Props) {
  return props.popout ? <WithAgents {...props} limits={NO_LIMITS} /> : <WithLimits {...props} />;
}

function WithLimits(props: Props) {
  const usage = useUsage();
  const { to } = useNavigation();
  const show = useRef(to);
  useLayoutEffect(() => { show.current = to; }, [to]);
  const limits = useMemo(() => nearlyUsedUp(usage, Date.now(), () => show.current(proxyView("usage"))), [usage.accounts, usage.alert, usage.readFailed]);
  return <WithAgents {...props} limits={limits} />;
}

type Limits = { limits: readonly Notice[] };

function WithAgents(props: Props & Limits) {
  const reach = useAgentReach();
  const layout = useLayoutPort();
  const cover = coversChat(layout.state);
  return reach ? <Reaching {...props} reach={reach} layout={layout} cover={cover} />
    : <Corner {...props} reach={null} layout={layout} cover={null} agents={NOBODY} recent={NOBODY} />;
}

type Reach = NonNullable<ReturnType<typeof useAgentReach>>;

function Reaching({ reach, layout, cover, ...props }: Props & Limits & { reach: Reach; layout: LayoutPort; cover: InFront | null }) {
  const { agents, recent: last } = reach.useAgents(cover !== null);
  // The chat looked at last is the one that is behind.
  const lastChat = useRef<string | null>(null);
  const seen = inSight(layout.state).find(isChatSurface)?.id;
  useEffect(() => { if (seen) lastChat.current = seen; }, [seen]);
  const behind = cover && chatBehind(layout.state, lastChat.current);
  const name = textParam(behind, "target");
  const agentId = textParam(behind, "agentId");
  const about = useWhatIsShown(cover?.surface.id)?.agent;
  const recent = useMemo(() => {
    // Whose work is looked at, then the one of the chat behind it.
    const its = about ? agents.find((agent) => agent.agentId === about || agent.name === about) : undefined;
    const first = agents.find((agent) => agentId ? agent.agentId === agentId : name !== "" && agent.name === name);
    const hand = [its, first, ...last.map((key) => agents.find((agent) => agent.key === key))].filter((agent) => agent !== undefined);
    return [...new Set(hand)].slice(0, 3);
  }, [about, agentId, agents, last, name]);
  return <Corner {...props} reach={reach} layout={layout} cover={agents.length ? cover : null} agents={agents} recent={recent} />;
}

/** Keeps where the person came from while a card brings them into a chat, and lets go of it when they leave that chat. */
function useWayBack(layout: LayoutPort, openKeys: ReadonlySet<string>) {
  const navigation = useNavigation();
  const live = useRef({ layout, navigation });
  useLayoutEffect(() => { live.current = { layout, navigation }; }, [layout, navigation]);
  useEffect(() => provideChatOrigin(({ name, agentId }) => {
    const state = live.current.layout.getState?.() ?? live.current.layout.state;
    const surface = surfaceInFront(state);
    if (!surface) return null;
    const place = readChatPlace();
    if (isChatSurface(surface)) {
      const [target, id] = [textParam(surface, "target"), textParam(surface, "agentId")];
      // From one chat to the next the way back stays the one to where it began.
      if (place?.origin && isChatOf(place, target, id)) return place.origin;
      if (agentId && id ? agentId === id : name === target) return null;
    }
    const filled = state.maximized?.surfaceId === surface.id;
    const takeover = activeWorkbenchViewIdFromSnapshot();
    return {
      title: titleInFront(surface),
      back: () => {
        const { layout: port, navigation: nav } = live.current;
        if (takeover || !(port.getState?.() ?? port.state).surfaces[surface.id]) nav.back();
        else if (filled) port.maximizeSurface(surface.id);
        else port.focusSurface(surface.id);
      },
    };
  }), []);
  const steps = useRef({ arrived: 0, open: 0 });
  useEffect(() => {
    const place = readChatPlace();
    if (!place) return;
    const there = inSight(layout.state).some((surface) => isChatSurface(surface) && isChatOf(place, textParam(surface, "target"), textParam(surface, "agentId")));
    if (there) steps.current.arrived = place.landing;
    else if (steps.current.arrived === place.landing) leaveChatPlace();
  }, [layout.state]);
  useEffect(() => {
    const place = readChatPlace();
    if (!place?.question) return;
    if (openKeys.has(place.question.key)) steps.current.open = place.landing;
    else if (steps.current.open === place.landing) settleChatPlace();
  }, [layout.state, openKeys]);
}

function Corner({ requests, limits, reach, layout, cover, agents, recent }: Props & Limits & {
  reach: Reach | null; layout: LayoutPort; cover: InFront | null; agents: readonly ReachableAgent[]; recent: readonly ReachableAgent[];
}) {
  const corner = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const main = useRef<HTMLButtonElement>(null);
  const [stack, setStack] = useState<readonly Face[]>([]);
  const [visibleDock, setVisibleDock] = useState<string | null>(null);
  const [foldedPin, setFoldedPin] = useState<string | null>(null);
  const [byKeyboard, setByKeyboard] = useState(false);
  const [pinned, setPinned] = useState(readPinned);
  const face = stack.at(-1) ?? null;
  const live = useRef<{ waiting: readonly Waiting[]; stack: readonly Face[]; held: boolean }>({ waiting: [], stack, held: false });
  // Something new may come up: nothing is open, or only the pinned chat, and nobody writes in it.
  const free = useCallback(() => !live.current.stack.length || (live.current.held && !corner.current?.contains(document.activeElement)), []);

  const arrive = useCallback((find: (line: Waiting) => boolean) => {
    const line = live.current.waiting.find(find);
    if (line && free()) setStack([{ at: "come", key: line.key }]);
  }, [free]);
  const onNotify = useCallback((notice: NeedsYouNotice) => {
    // The list it names was read a moment ago and is drawn next.
    window.setTimeout(() => arrive(({ item }) => item === notice.id));
  }, [arrive]);
  const needs = useWaitingForPerson(requests, onNotify);
  const { waiting, receipts } = needs;
  const { notices: unseen, dismiss } = useNotices(reach, limits);
  // An answer in a chat that is in sight is no news, in whichever window that is.
  const windows = useSyncExternalStore(subscribeOsWindows, getOsWindows, getOsWindows);
  const here = currentWindowId();
  const [notices, inView] = useMemo(() => {
    const chats = [...inSight(layout.state), ...windows.flatMap(({ windowId, surfaces }) => windowId === here ? [] : surfaces.filter((surface) => surface.inSight))]
      .filter((surface) => isChatSurface(surface));
    const isIn = (notice: Notice) => !!notice.agentKey && (notice.agentKey === visibleDock || chats.some((chat) => isWith(chat, notice)));
    return [unseen.filter((notice) => !isIn(notice)), unseen.filter(isIn)];
  }, [here, layout.state, unseen, visibleDock, windows]);
  useEffect(() => dismiss(inView), [dismiss, inView]);
  useWayBack(layout, needs.openKeys);
  useLayoutEffect(() => { live.current = { waiting, stack, held: pinned !== null && face?.at === "talk" && face.agent === pinned }; }, [face, pinned, stack, waiting]);

  // An agent that stops and asks has no other sign: it arriving is the cue, never at first sight.
  const asked = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const before = asked.current;
    asked.current = new Set(requests.map(({ key }) => key));
    const added = before && requests.filter(({ key }) => !before.has(key)).at(-1);
    if (added) arrive(({ key }) => key === added.key);
  }, [arrive, requests]);
  const told = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => {
    const before = told.current;
    told.current = new Set(notices.map(({ key }) => key));
    const added = before && notices.find(({ key, agentKey }) => agentKey && !before.has(key));
    if (added && free()) setStack([{ at: "answer", notice: added }]);
  }, [free, notices]);

  // A pinned chat stands open everywhere, also beside other chats, but where its own chat is in sight.
  // It takes no focus when it comes by itself.
  const pinnedAgent = agents.find(({ key }) => key === pinned);
  const itsChat = !!pinnedAgent && (visibleDock === pinnedAgent.key || inSight(layout.state).some((surface) => isChatSurface(surface) && isWith(surface, pinnedAgent)));
  const pin = itsChat ? undefined : pinnedAgent;
  // Agents can be written to from here.
  const reachable = cover !== null || pin !== undefined;
  const held = face?.at === "talk" && pin?.key === face.agent;
  const [byItself, setByItself] = useState(false);
  const pinKey = pin?.key;
  useEffect(() => {
    if (!pinKey || foldedPin === pinKey || stack.length) return;
    setByItself(true);
    setStack([{ at: "talk", agent: pinKey }]);
  }, [foldedPin, pinKey, stack.length]);
  useEffect(() => {
    if (itsChat) setStack((faces) => faces.some((open) => open.at === "talk" && open.agent === pinned) ? [] : faces);
  }, [itsChat, pinned]);
  const railClosed = useWorkbenchViewSlotLocks().right?.mode === "locked-closed";
  const slotsStore = useWholeScreenSlotsStore();
  const isPhone = usePhoneLayout();
  const railShell = useRailShell();
  const wholeScreenOwner = useWholeScreenSurface(layout.state, !isPhone && railShell.narrow !== true);
  const reasons = (waiting.length ? 1 : 0) + (notices.length ? 1 : 0) + (reachable ? 1 : 0);
  const shown = reasons > 0 || face !== null;

  const shut = useCallback(() => { setStack([]); }, []);
  const back = useCallback(() => setStack((faces) => faces.slice(0, -1)), []);
  const go = useCallback((next: Face) => { setStack((faces) => [...faces, next]); }, []);
  const everything = () => { setStack([{ at: "fan" }]); };
  const showNeeds = () => go(waiting.length === 1 ? { at: "card", key: waiting[0]!.key } : { at: "need" });
  const writeTo = (agent: string) => { setByItself(false); setFoldedPin(null); setStack((faces) => [...faces.filter(({ at }) => at === "fan"), { at: "talk", agent }]); };
  const press = (keyboard: boolean) => {
    setByKeyboard(keyboard);
    if (face) shut();
    else if (pin) writeTo(pin.key);
    else if (reasons > 1 || reachable) everything();
    else if (waiting.length) showNeeds();
    else if (notices.length) go({ at: "news" });
  };
  const hold = (key: string) => {
    const next = pinned === key ? null : key;
    setFoldedPin(null);
    setPinned(next);
    try {
      if (next) localStorage.setItem(PINNED, next);
      else localStorage.removeItem(PINNED);
    } catch {
      // Held for as long as this window is open.
    }
  };

  // What a face was about can end while it is shown.
  const line = face && "key" in face ? lineFor(face.key, needs) : null;
  const partner = face?.at === "talk" ? agents.find(({ key }) => key === face.agent) : undefined;
  const lost = !face ? false
    : face.at === "card" || face.at === "come" ? !line
    : face.at === "need" ? !waiting.length
    : face.at === "fan" ? !reasons
    : face.at === "talk" ? !partner
    // Read elsewhere, for instance because the person went into that chat.
    : face.at === "answer" ? !notices.some(({ key }) => key === face.notice.key) : false;
  useEffect(() => {
    if (!lost) return;
    setStack((faces) => {
      const rest = faces.slice(0, -1);
      return rest.at(-1)?.at === "need" && !live.current.waiting.length ? rest.slice(0, -1) : rest;
    });
  }, [lost]);
  // The last list one has read is gone when it is left, and a chat in sight needs no notice.
  const read = useRef<readonly Notice[]>([]);
  useEffect(() => {
    if (face?.at === "news") read.current = notices;
    else if (read.current.length) { dismiss(read.current); read.current = []; }
    if (face?.at === "talk") dismiss(notices.filter(({ agentKey }) => agentKey === face.agent));
  }, [dismiss, face, notices]);

  const { looked, wake } = useStepsBack(corner, face === null && shown, waiting.length > 0 || reachable, `${waiting.map(({ key }) => key).join()} ${notices.map(({ key }) => key).join()} ${cover?.surface.id ?? ""}`);
  // What stands in this corner leaves it free.
  useLayoutEffect(() => {
    if (!shown) return;
    const page = document.documentElement;
    page.dataset.lensAccess = "";
    return () => { delete page.dataset.lensAccess; };
  }, [shown]);
  useCornerRoom(body, shown && face !== null && face.at !== "fan");
  useMorph(body, !shown ? "none" : face?.at ?? "button");

  // Not looked at, it folds by itself: never with words in it, and never a card somebody has opened.
  // A chat that was opened, or whose agent is at work, waits with the person for the answer.
  const passes = face?.at === "come" || face?.at === "answer" ? PASSES_MS
    : face?.at === "fan" ? FOLDS_MS : 0;
  const [touched, setTouched] = useState(0);
  const touch = useCallback(() => setTouched((times) => times + 1), []);
  useEffect(() => {
    if (!passes) return;
    const timer = window.setTimeout(() => {
      const inside = corner.current;
      if (inside?.matches(":hover") || inside?.querySelector("[data-choosing], .lens-composer-attachment-chip") || [...inside?.querySelectorAll("textarea") ?? []].some(({ value }) => value.trim())) touch();
      else shut();
    }, passes);
    return () => window.clearTimeout(timer);
  }, [passes, shut, touch, touched, stack]);

  // Escape takes one step back, a press beside it closes it.
  const steps = stack.length;
  useEffect(() => steps && !held ? bindFloatingEscapeDismissal(back) : undefined, [back, held, steps]);
  const inside = useRef<Event | null>(null);
  useEffect(() => {
    if (!steps || held) return;
    const beside = (event: Event) => {
      if (inside.current === event || corner.current?.contains(event.target as Node)) return;
      // Words in a card would be lost with it.
      if ([...corner.current?.querySelectorAll<HTMLInputElement>(".lens-need-own input, .lens-need textarea") ?? []].some(({ value }) => value.trim())) return;
      shut();
    };
    // A press into a page of its own is told only by the focus going there.
    const left = () => { if (/^(IFRAME|WEBVIEW)$/.test(document.activeElement?.tagName ?? "")) shut(); };
    document.addEventListener("pointerdown", beside);
    window.addEventListener("blur", left);
    return () => {
      document.removeEventListener("pointerdown", beside);
      window.removeEventListener("blur", left);
    };
  }, [held, shut, steps]);

  // The focus follows what opens, and comes back to the button.
  const faceKey = face ? `${face.at}:${"key" in face ? face.key : "agent" in face ? face.agent : ""}` : "";
  const lastFace = useRef("");
  useLayoutEffect(() => {
    const before = lastFace.current;
    lastFace.current = faceKey;
    if (before === faceKey) return;
    const active = document.activeElement;
    const free = !active || active === document.body || corner.current?.contains(active);
    if (!faceKey) {
      if (free) main.current?.focus({ preventScroll: true });
      return;
    }
    if (byItself) return;
    if (faceKey.startsWith("come:") || faceKey.startsWith("answer:") || (faceKey.startsWith("fan") && !byKeyboard && !before)) return;
    if (!body.current?.contains(document.activeElement)) body.current?.querySelector<HTMLElement>(".lens-access-face")?.focus({ preventScroll: true });
  }, [byItself, byKeyboard, faceKey]);

  if (!shown) return null;

  const keys: FanKey[] = [
    ...(waiting.length ? [{ id: "need", label: "Needs you", icon: Inbox, count: waiting.length, hot: true, choose: showNeeds }] : []),
    ...(notices.length ? [{ id: "news", label: "Notifications", icon: Bell, count: notices.length, choose: () => go({ at: "news" }) }] : []),
    ...(reachable ? [{ id: "team", label: "All agents", icon: Users, count: 0, choose: () => go({ at: "team" }) }] : []),
  ];
  const openNotice = (notice: Notice) => {
    dismiss([notice]);
    if (notice.agentKey && agents.some(({ key }) => key === notice.agentKey)) writeTo(notice.agentKey); // One replies to what one sees.
    else { shut(); notice.open?.(); }
  };
  const openChat = ({ key, name, agentId }: ReachableAgent) => {
    if (openChatAtPlace({ name, agentId }, null, () => reach?.openChat(key) ?? false)) shut();
  };
  const leave = () => { if (stack.length > 1) back(); else if (reasons > 1 || reachable) everything(); else shut(); };
  const said = waiting.length ? `${waiting.length} need${waiting.length === 1 ? "s" : ""} you` : notices.length ? `${notices.length} new` : "Ease of access";

  const button = <button ref={main} type="button" className="lens-access-button" aria-expanded={face !== null} aria-haspopup="menu"
    aria-label={face ? "Close" : pin ? `Message ${pin.name}, ${said}` : said} title={face ? "Close" : pin ? `Message ${pin.name}` : undefined}
    onFocus={wake} onClick={(event) => press(event.detail === 0)}>
    {face ? <X aria-hidden="true" /> : <>
      <TurningOutline />
      {pin && <i className="lens-access-held" aria-hidden="true"><Pin fill="currentColor" /></i>}
      <NewsRings count={waiting.length * 1000 + notices.length}>{waiting.length ? <b className="lens-access-count" aria-hidden="true">{waiting.length}</b> : notices.length ? <i className="lens-access-new" aria-hidden="true" /> : null}</NewsRings>
    </>}
  </button>;

  const content = !face || face.at === "fan" ? button
    : face.at === "need" ? <><FaceHead title="Needs you" back={leave} /><WaitingList waiting={waiting} choose={(key) => go({ at: "card", key })} /></>
    : face.at === "card" ? line && <WaitingCard key={line.key} line={line} needs={needs} receipts={receipts} close={stack.length > 1 ? back : shut} left={shut} />
    : face.at === "come" ? line && <Passing seed={line.seed} name={line.who} text={line.title} main="Look" act={() => setStack([{ at: "card", key: line.key }])} close={shut} />
    : face.at === "answer" ? <Passing seed={face.notice.seed!} name={face.notice.name!} text={face.notice.text} main="Reply" act={() => openNotice(face.notice)} close={shut}
      tick={() => { dismiss([face.notice]); shut(); }} />
    : face.at === "news" ? <><FaceHead title="Notifications" back={leave}>{notices.length > 1 && <Button variant="ghost" size="sm" onClick={() => dismiss(notices)}>Mark all as read</Button>}</FaceHead>
      <NoticeList notices={notices} choose={openNotice} tick={(notice) => dismiss([notice])} /></>
    : face.at === "team" ? <><FaceHead title="Agents" back={leave} /><AgentPicker agents={agents} choose={writeTo} /></>
    : partner && reach && <Talk key={partner.key} reach={reach} agent={partner} cover={cover} quiet={byItself} engage={() => setByItself(false)}
      fold={() => { if (held) setFoldedPin(partner.key); shut(); }}
      pin={reachable ? { held: pinned === partner.key, toggle: () => hold(partner.key) } : undefined}
      others={reachable || waiting.length || notices.length ? waiting.length : null} back={everything} somebodyElse={() => go({ at: "team" })} openChat={() => openChat(partner)}
      dock={wholeScreenOwner && slotsStore
        ? () => {
            if (!reach.renderDockedChat || reach.canDockChat?.(partner) === false) return false;
            const partnerKey = partner.key;
            const fallbackPartner = partner;
            slotsStore.dockChat(wholeScreenOwner.id, {
              id: partnerKey,
              title: fallbackPartner.name,
              avatar: <Identicon seed={fallbackPartner.seed} className="lens-pane-tab-avatar u-shrink-0" />,
              content: (
                <DockedConversation
                  ownerId={wholeScreenOwner.id}
                  ownerSurface={wholeScreenOwner}
                  reach={reach}
                  agentKey={partnerKey}
                  capturedAgent={fallbackPartner}
                  onVisible={setVisibleDock}
                />
              ),
              onUndock: () => {
                writeTo(partnerKey);
              },
            });
            shut();
            return true;
          }
        : railClosed ? undefined : () => { const docked = reach.dockChat(partner.key); if (docked) shut(); return docked; }} />;

  return <div ref={corner} className="lens-access" data-face={face?.at ?? "button"} data-looked={face ? "there" : looked}
    onPointerDownCapture={(event: ReactPointerEvent) => { inside.current = event.nativeEvent; if (passes) touch(); }} onKeyDownCapture={passes ? touch : undefined}>
    {face?.at === "fan" && <Fan agents={reachable ? recent : NOBODY} keys={keys} write={writeTo} focused={byKeyboard} />}
    <div ref={body} className="lens-access-body">
      <div className="lens-access-plate" aria-hidden="true" />
      <div className="lens-access-face" {...(face && face.at !== "fan" && { role: face.at === "come" || face.at === "answer" ? "status" : "dialog", "aria-label": NAMES[face.at] ?? `Chat with ${partner?.name}`, tabIndex: -1 })}>{content}</div>
    </div>
    {/* Over a page of its own the pointer is not heard: a thin strip at the edge hears it. */}
    {looked === "gone" && !face && <span className="lens-access-edge" aria-hidden="true" onPointerEnter={wake} />}
  </div>;
}

/** Docked real Conversation resolves its agent live by key so session restarts reconnect cleanly. */
function DockedConversation({
  ownerId,
  ownerSurface,
  reach,
  agentKey,
  capturedAgent,
  onVisible,
}: {
  ownerId: string;
  ownerSurface: SurfaceInstance;
  reach: AgentReach;
  agentKey: string;
  capturedAgent: ReachableAgent;
  onVisible(key: string | null): void;
}) {
  const rightState = useSurfaceRightState(ownerId);
  const visible = rightState.open && rightState.activeTabId === "@chat";
  const lookedAt = useLookedAt(ownerSurface);
  return reach.renderDockedChat
    ? reach.renderDockedChat({
        agentKey,
        seat: capturedAgent.seat,
        gatewayUrl: capturedAgent.gatewayUrl ?? null,
        sourceEpoch: capturedAgent.sourceEpoch ?? 0,
        active: visible,
        onVisible,
        lookedAt,
      })
    : null;
}

/** Somebody wrote or asks: one line, with one key. An answer can be ticked off; a question only put aside. */
function Passing({ seed, name, text, main, act, close, tick }: { seed: string; name: string | null; text: string; main: string; act(): void; close(): void; tick?(): void }) {
  return <div className="lens-access-passing">
    <Identicon seed={seed} /><p>{name && <b>{name}</b>} {text}</p>
    {tick && <Button variant="ghost" size="sm" onClick={tick}>Mark as read</Button>}
    <Button variant="primary" size="sm" onClick={act}>{main}</Button>
    {!tick && <IconButton variant="ghost" size="icon-sm" aria-label="Not now" title="Not now" onClick={close}><X aria-hidden="true" /></IconButton>}
  </div>;
}

type Needs = ReturnType<typeof useWaitingForPerson>;

/** The one card everything uses, for one line of the list. */
function WaitingCard({ line, needs, receipts, close, left }: { line: Waiting; needs: Needs; receipts: Needs["receipts"]; close(): void; left(): void }) {
  const pressGuard = useHeldControlPressGuard();
  const now = Date.now();
  // Its own key opens the chat; then the card has done its work here.
  const landing = useSyncExternalStore(subscribeChatPlace, () => readChatPlace()?.landing ?? 0);
  const before = useRef(landing);
  useEffect(() => { if (landing > before.current) left(); }, [landing, left]);
  const { row, request } = line;
  return <div className="lens-access-card">
    <IconButton variant="ghost" size="icon-sm" className="lens-access-close" aria-label="Close" title="Close" onClick={close}><X aria-hidden="true" /></IconButton>
    {request ? <AgentRequestCard request={request} now={now} pressGuard={pressGuard} />
      : row?.body.kind === "decision" && row.body.decision.linkedTicketId ? <DecisionWithTicket line={line} needs={needs} receipts={receipts} now={now} />
      : row ? <RowCard row={row} needs={needs} receipts={receipts} now={now} />
      : <p className="lens-access-none" role="status">Loading…</p>}
  </div>;
}

function RowCard({ row, needs, receipts, now }: { row: NonNullable<Waiting["row"]>; needs: Needs; receipts: Needs["receipts"]; now: number }) {
  return <SubjectDiscussionProvider><NeedDiscussions rows={[row]}>
    <NeedsYouCard row={row} now={now} decisions={needs.decisions} receipt={receipts.find((receipt) => receipt.row.key === row.key)} />
  </NeedDiscussions></SubjectDiscussionProvider>;
}

/** The ticket a decision is about is read only while its card is open. */
function DecisionWithTicket({ line, ...rest }: { line: Waiting; needs: Needs; receipts: Needs["receipts"]; now: number }) {
  const { actions } = useProjectActionItems(officialProjectIntegration(listRegisteredProjectIntegrations(), "action-board")?.integration.actionItems);
  const row = line.row!;
  const known = useMemo(() => {
    if (row.body.kind !== "decision") return row;
    const { linkedTicketId } = row.body.decision;
    return { ...row, body: { ...row.body, about: actions.find(({ id }) => id === linkedTicketId) } };
  }, [actions, row]);
  return <RowCard row={known} {...rest} />;
}

/** Build the "what the person is looking at" context from a covered or whole-screen surface. */
function useLookedAt(surface: SurfaceInstance | null, fallbackWords?: string): DockedChatContext | null {
  const declared = useSurfaceHeaderDeclaration(surface?.id);
  const shown = useWhatIsShown(surface?.id);
  return surface
    ? {
        icon: ICONS[surface.kind] ?? AppWindow,
        words: shown?.words ?? fallbackWords ?? lookedAtWords(surface),
        title: shown?.text ?? titleInFront(surface),
        link: oneLine(shown?.text ?? (declared?.link?.trim() || titleInFront(surface))),
      }
    : null;
}

/** Only the surrounding controls belong to the corner. */
function Talk({ reach, agent, cover, quiet, engage, fold, pin, others, back, somebodyElse, openChat, dock }: {
  reach: AgentReach;
  agent: ReachableAgent;
  cover: InFront | null;
  quiet: boolean;
  engage(): void;
  fold(): void;
  pin?: { held: boolean; toggle(): void };
  others: number | null;
  back(): void;
  somebodyElse(): void;
  openChat(): void;
  dock?(): boolean;
}) {
  const lookedAt = useLookedAt(cover?.surface ?? null, cover?.words);
  const [refused, setRefused] = useState(false);
  const chat = reach.renderDockedChat?.({
    agentKey: agent.key, seat: agent.seat, gatewayUrl: agent.gatewayUrl ?? null,
    sourceEpoch: agent.sourceEpoch ?? 0, corner: true, active: !quiet, lookedAt,
  });
  return <section className="lens-access-chat" onPointerDownCapture={quiet ? engage : undefined}
    onFocusCapture={quiet ? engage : undefined}>
    <header>
      {others !== null && <IconButton variant="ghost" size="icon-sm" aria-label={others ? `Menu, ${others} need you` : "Menu"}
        title="Menu" onClick={back}><Settings aria-hidden="true" /></IconButton>}
      <button type="button" className="lens-access-who" aria-label={`Somebody else than ${agent.name}`}
        title="Somebody else" onClick={somebodyElse}><Identicon seed={agent.seed} /></button>
      <h2>{agent.name}</h2>
      <Button variant="ghost" size="sm" className="lens-access-to-chat" onClick={openChat} aria-label="Open chat" title="Open chat">
        <span>Open chat</span><ChevronRight aria-hidden="true" />
      </Button>
      {dock && <IconButton variant="ghost" size="icon-sm" aria-label="Dock to right rail" title="Dock to right rail"
        onClick={() => { if (!dock()) setRefused(true); }}><PanelRight aria-hidden="true" /></IconButton>}
      {pin && <IconButton variant="ghost" size="icon-sm" aria-pressed={pin.held} onClick={pin.toggle}
        aria-label={pin.held ? "Let go of this chat" : "Pin this chat"} title={pin.held ? "Let go of this chat" : "Pin this chat"}>
        <Pin aria-hidden="true" fill={pin.held ? "currentColor" : "none"} />
      </IconButton>}
      <IconButton variant="ghost" size="icon-sm" aria-label="Hide the chat" title="Hide the chat" onClick={fold}>
        <ChevronDown aria-hidden="true" />
      </IconButton>
    </header>
    {refused && <p className="lens-access-trouble" role="alert">The chat couldn’t move to the rail. Try again in a moment.</p>}
    <div className="lens-access-conversation">{chat ?? <p role="status">Chat unavailable.</p>}</div>
  </section>;
}
