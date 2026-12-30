import type { StartOffer, StartView } from "../../../../plugins/lens.nexus/ui/components/StartPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./start.css";

const { Below, Greeting, Mark, Message, Model, Picture, Roles, Settings } = partsOfLens<StartOffer>();

/** An empty page that is not empty: the question stands at the left, in the landscape. */
export default function Start({ ready, asking }: StartView) {
  return <div className="sl-view sl-start" data-ready={ready ? "" : undefined}>
    <Picture kind="backdrop" name="start" />
    <Settings />
    <Mark />
    <div className="nx-first-talk" data-connect={asking ? "" : undefined}>
      {ready && <h1>What shall we do?</h1>}
      {!asking && <><Message /><Model /></>}
      <Below />
      {!asking && <><Roles /><Greeting /></>}
    </div>
  </div>;
}
