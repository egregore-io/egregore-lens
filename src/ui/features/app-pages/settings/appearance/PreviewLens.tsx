import { Identicon } from "@/ui/design/primitives/display/Identicon";
import { Picture } from "@/ui/theme-views/Picture";
import { LookFigure } from "./LookFigure";
import type { Look } from "./look";

const AGENTS = ["Tilda", "Milo", "Nora"], TASKS = ["Which lamp for the pier?", "Light comes on at dusk", "Boats in the list"];

/** A small Lens. It wears the look because it goes by the same tokens; nothing in it can be used. */
export function PreviewLens({ look: { appearance, inks } }: { look: Look }) {
  return (
    <div className="lens-look-mini" aria-hidden="true" data-testid="appearance-workbench-preview" data-surface={appearance.surface} data-density={appearance.density} data-senders={appearance.chatSenders}>
      <div className="lens-look-plate" data-part="rail">{AGENTS.map((name) => <span key={name}><Identicon seed={name} /><b>{name}</b></span>)}</div>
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
        </div>
        <div className="lens-look-write">Write to Tilda</div>
      </div>
      <div className="lens-look-plate" data-part="side">
        <div className="lens-look-cover"><Picture kind="project" index={2}><LookFigure inks={inks} /></Picture><b>Harbour</b></div>
        {TASKS.map((task) => <p key={task}>{task}</p>)}
      </div>
    </div>
  );
}
