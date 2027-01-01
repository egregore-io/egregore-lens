import type { StartOffer, StartView } from "../../../../plugins/lens.nexus/ui/components/StartPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import { Sculpture } from "../Sculpture";
import "./views.css";
import "./start.css";

const { Below, Greeting, Mark, Message, Model, Roles, Settings } = partsOfLens<StartOffer>();

/** Something large passes overhead in the light, and below it one writes the first words. */
export default function Start({ ready, asking }: StartView) {
  return <div className="ds-view ds-start" data-ready={ready ? "" : undefined}>
    <div className="ds-start-over" aria-hidden="true"><i /><Sculpture form="manta" at={22} zoom={1.5} y={.12} /></div>
    <Settings />
    <Mark />
    <div className="nx-first-talk" data-connect={asking ? "" : undefined}>
      {ready && <h1>What shall we do?</h1>}
      {!asking && <div className="ds-start-write"><Message /><div><Greeting /><Model /></div></div>}
      <Below />
      {!asking && <Roles />}
    </div>
  </div>;
}
