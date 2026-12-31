import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { DecisionMark } from "@/ui/features/references/chips/ReferenceChip";
import { PeekPlace } from "@/ui/features/references/chips/PeekPlace";
import { ProjectsHomeNeedsProvider } from "@/ui/extensions/projects-dashboard/ProjectsHomeNeeds";
import { ProjectsRoom } from "@/ui/extensions/projects-dashboard/ProjectsRoom";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import { namedParts, ThemeView, useDrawnByTheme } from "@/ui/theme-views/ThemeView";
import { Picture } from "@/ui/theme-views/Picture";
import { useWindowMark, WindowPlace } from "@/ui/workbench/chrome/WindowPlace";
import { BriefFiles, BriefHelpers } from "../../../../../../plugins/lens.nexus/ui/AgentBriefParts";
import type { BesideOffer, BesideParts } from "../../../../../../plugins/lens.nexus/ui/BesidePlace";
import "../../../../../../plugins/lens.nexus/ui/agentBriefRail.css";
import "@/ui/features/references/chips/chips.css";
import { ALERTS, BESIDE, DECISION, FILES, FLEETS, HELPERS, NOW, PROJECTS, TICKETS } from "./previewSample";

/** The narrowest window that everything has room in. The small Lens is laid out at least as wide, and then made smaller as a whole. */
const WIDTH = 1280;
const NOTHING = () => {};

const BESIDE_PARTS: BesideOffer = {
  ...namedParts("Back", "Face", "Identity", "Actions", "Now", "Part", "Files", "Helpers"),
  Place: () => <Picture kind="project" index={2} />,
};
const beside: BesideParts = {
  Back: null, Part: null,
  Face: <div className="nx-brief-avatar-slot"><Identicon seed={BESIDE.name} className="nx-brief-avatar" /></div>,
  Identity: <div className="nx-brief-identity"><b className="nx-brief-name">{BESIDE.name}</b><span className="nx-brief-status" data-tone="working"><i className="nx-brief-status-dot" />Working</span></div>,
  Actions: <div className="nx-brief-actions">{["Message", "Agent page", "Memory"].map((action) => <span key={action} className="nx-brief-action-btn">{action}</span>)}</div>,
  Now: <div className="nx-brief-main"><p className="nx-brief-headline">Makes the light come on at dusk</p></div>,
  Files: <BriefFiles files={FILES} stepBegan={0} none="" onOpen={NOTHING} />,
  Helpers: <BriefHelpers helpers={HELPERS} />,
};

/** The page of the projects itself, with projects that are made up. */
function Projects() {
  return <ProjectsHomeNeedsProvider rows={[]} onOpenItem={NOTHING}>
    <div className="lens-projects-dashboard-home"><div className="lens-projects-dashboard-inner"><div className="lens-projects-home">
      <ProjectsRoom paneId="appearance-preview" page={null} first={null} cards={PROJECTS} shown={PROJECTS} archived={[]} loading={false} partial={false}
        drawn={NOTHING} choose={NOTHING} enter={NOTHING} restore={NOTHING}
        search={{ query: "", set: NOTHING, keys: NOTHING, refresh: NOTHING, refreshing: false }}
        filter={{ value: "all", all: "all", choose: NOTHING, labels: { all: "All" }, totals: { all: PROJECTS.length }, clear: NOTHING }}
        sort={{ value: "recent", choose: NOTHING, labels: { recent: "Recent" } }}
        requests={[]} requestsByProject={new Map()} alerts={ALERTS} fleets={FLEETS} tickets={TICKETS} subagents={[]} now={NOW} />
    </div></div></div>
  </ProjectsHomeNeedsProvider>;
}

/** A question beside the chat, where there is room for it and the theme draws one. */
function Question() {
  if (!useDrawnByTheme("peek.decision")) return null;
  return <div className="lens-look-peek"><div className="lens-hovercard-content lens-peek">
    <PeekPlace place="peek.decision" title={DECISION.title} head={null} parts={{
      Mark: <DecisionMark state="open" />, Label: <> Decision<span className="lens-peek-scope">{DECISION.ref}</span></>, Tools: null,
      Title: <div className="lens-peek-title">{DECISION.title}</div>, Facts: <div className="lens-peek-meta"><span className="lens-peek-state lens-peek-st-wait">Waiting for you</span></div>,
    }}><div className="lens-peek-row-cont"><div className="lens-peek-text">{DECISION.context}</div></div></PeekPlace>
  </div></div>;
}

/**
 * Lens as large as a real window, made small. The window, what stands beside a chat, the projects and the peek are drawn by the
 * views of the theme, in the same way as in the window itself; where it has none, they stand as Lens arranges them.
 */
export default function SmallLens({ scene, rail, chat, side }: { scene: "chat" | "projects"; rail: ReactNode; chat: ReactNode; /** Beside the chat, when the theme does not draw that. */ side: ReactNode }) {
  const room = useRef<HTMLDivElement>(null);
  const [{ width, height }, setRoom] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = room.current;
    if (!element) return;
    const measure = () => setRoom({ width: element.clientWidth, height: element.clientHeight });
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const size = new ResizeObserver(measure);
    size.observe(element);
    return () => size.disconnect();
  }, []);
  const windowMark = useWindowMark();
  const scale = width ? Math.min(1, width / WIDTH) : 1;
  return (
    <div ref={room} className="lens-look-small">
      <div className="lens-app-shell" {...windowMark} style={width ? { width: width / scale, height: height / scale, transform: `scale(${scale})` } : undefined}>
        <WindowPlace popout={false} />
        <div className="lens-shell-titlebar" />
        <div className="lens-tiled-root">
          <div className="lens-tiled-rail">{rail}</div>
          <div className="lens-tiled-content"><div className="lens-tiled-content-row">
            <div className="lens-tiled-main">{scene === "chat" ? <>{chat}<Question /></> : <Projects />}</div>
            {scene === "chat" && <div className="lens-tiled-side">
              <ThemeView place="chat.beside" given={BESIDE} components={BESIDE_PARTS} parts={beside} frame={(view) => <aside className="nx-brief-rail">{view}</aside>}>{side}</ThemeView>
            </div>}
          </div></div>
        </div>
      </div>
    </div>
  );
}
