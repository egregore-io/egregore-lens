import { useStrip, type ActivityStore } from "./store";
import { stateWord } from "./words";

/** On the tab while something runs. */
export function RunningMark({ store, itemId }: { store: ActivityStore; itemId: string }) {
  const running = useStrip(store, itemId)?.running ?? 0;
  return running ? <i className="activity-dot" data-state="running" role="img" aria-label={`${running} running`} title={`${running} running`} /> : null;
}

/** The last ten on a ticket's card, and in a word how it stands. */
export function CardStrip({ store, itemId }: { store: ActivityStore; itemId: string }) {
  const strip = useStrip(store, itemId);
  if (!strip?.recent.length) return null;
  const word = strip.running ? `${strip.running} running` : strip.last ? stateWord[strip.last][0]!.toUpperCase() + stateWord[strip.last].slice(1) : "";
  return <span className="activity-card" role="img" aria-label={`Builds: ${word || "none ran"}`} title={`Builds: ${word || "none ran"}`}>
    {word ? <span>{word}</span> : null}
    <span className="activity-mini">{strip.recent.map((state, at) => <i key={at} data-state={state} data-last={at === strip.lastAt || undefined} />)}</span>
  </span>;
}
