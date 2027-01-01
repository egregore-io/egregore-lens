import { lazy, Suspense } from "react";
import { Identicon } from "@/ui/design/primitives/display/Identicon";
import { Picture } from "@/ui/theme-views/Picture";
import { ChatEndPlace } from "@/ui/features/chat/ChatEndPlace";
import { useDrawnByTheme } from "@/ui/theme-views/ThemeView";
import { LookFigure } from "./LookFigure";
import type { Look } from "./look";

const AGENTS = ["Tilda", "Milo", "Nora"], TASKS = ["Which lamp for the pier?", "Light comes on at dusk", "Boats in the list"];
const SmallLens = lazy(() => import("./SmallLens"));

/** What the preview can show: the places in which the themes differ most. */
export const SCENES = [{ value: "chat", label: "Chat" }, { value: "projects", label: "Projects" }] as const;
export type Scene = (typeof SCENES)[number]["value"];

/** A small Lens. It wears the look because it goes by the same tokens and the same views; nothing in it can be used. */
export function PreviewLens({ look: { appearance, inks, name }, scene }: { look: Look; scene: Scene }) {
  const window = useDrawnByTheme("window"), beside = useDrawnByTheme("chat.beside");
  const rail = <div className="lens-look-plate" data-part="rail">{AGENTS.map((agent) => <span key={agent}><Identicon seed={agent} /><b>{agent}</b></span>)}</div>;
  const chat = (
    <div className="lens-look-plate" data-part="chat">
      <div className="lens-look-talk">
        <p data-mine="">Is the front page ready?</p>
        <div>
          <Identicon seed="Tilda" />
          <div>
            {appearance.chatDetail === "sleek" ? <p data-work="">Changed 2 files, ran 1 command</p>
              : <div data-work=""><p>Changed <code>front.tsx</code></p><p>Changed <code>front.css</code></p><p>Ran <code>npm test</code>, 14 passed</p></div>}
            <p>Yes. The new picture is in, and the page opens in under a second.</p>
            <pre>{'open("/front", { within: 900 })'}</pre>
          </div>
        </div>
        <ChatEndPlace working={false} />
      </div>
      <div className="lens-look-write">Write to Tilda</div>
    </div>
  );
  const side = (
    <div className="lens-look-plate" data-part="side">
      <div className="lens-look-cover"><Picture kind="project" index={2}><LookFigure inks={inks} /></Picture><b>Harbour</b></div>
      {TASKS.map((task) => <p key={task}>{task}</p>)}
    </div>
  );
  return (
    <div className="lens-look-scene" role="img" aria-label={`${name}: ${SCENES.find(({ value }) => value === scene)!.label}`} data-testid="appearance-workbench-preview"
      data-scene={scene} data-surface={appearance.surface} data-density={appearance.density} data-senders={appearance.chatSenders}>
      <div aria-hidden="true" {...{ inert: "" }}>
        {scene === "chat" && !window && !beside ? <div className="lens-look-mini">{rail}{chat}{side}</div>
          : <Suspense fallback={null}><SmallLens scene={scene} rail={rail} chat={chat} side={side} /></Suspense>}
      </div>
    </div>
  );
}
