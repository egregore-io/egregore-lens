import type { StartOffer, StartView } from "../../../../plugins/lens.nexus/ui/components/StartPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./start.css";

const { Below, Greeting, Mark, Message, Model, Picture, Roles, Settings } = partsOfLens<StartOffer>();

/** A postcard on the table: the words at the left, the stamp and whom it goes to at the right. The roles are strips to tear off. */
export default function Start({ ready, asking }: StartView) {
  return <div className="pp-view pp-start" data-ready={ready ? "" : undefined}>
    <Settings />
    <Mark />
    <article className="pp-card nx-first-talk" data-connect={asking ? "" : undefined}>
      <section>
        {ready && <h1>What shall we do?</h1>}
        {!asking && <Message />}
        <Below />
      </section>
      <section>
        <span className="pp-stamp"><Picture kind="backdrop" name="start" /></span>
        {!asking && <><Greeting /><Model /></>}
      </section>
    </article>
    {!asking && <div className="pp-tearoffs"><Roles /></div>}
  </div>;
}
