import { useState, type RefObject } from "react";
import { ChevronDown } from "lucide-react";
import { drawingAsText } from "../drawingStory";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";
import { Hairlines } from "./Hairlines";
import { PartIcon } from "./partIcons";
import { useOverview, type OverviewAction } from "./state";
import { FAULTS, LOST, runsOf, STORIES, storySteps, WITHOUT, type Step } from "./story";

const LONGEST = Math.max(...STORIES.map((_, way) => storySteps(way, "claude").length));
/** A story as a small line: which processes it passes, how long it is and where it ends. */
function Mini({ steps, end }: { steps: readonly Step[]; end?: "good" | "bad" }) {
  return <span className="kbo-mini" style={{ inlineSize: `${Math.max(16, steps.length / LONGEST * 100)}%` }}>{runsOf(steps).map((run, index) => <i key={index} data-place={run.place} style={{ flexGrow: run.to - run.from + 1 }} />)}{end && <u data-mood={end === "good" ? "back" : "bad"} />}</span>;
}
const SIGN: Record<string, string> = { main: "lens", bridge: "line", nexus: "hub" };

/** What one can look at: the everyday ways, what goes wrong and what happens without a part. */
export function StoryChoice({ within }: { within: RefObject<HTMLElement | null> }) {
  const { state: { way, agent, fault, missing }, dispatch } = useOverview(), [open, setOpen] = useState(false), [copied, setCopied] = useState(false);
  const choose = (story: Omit<Extract<OverviewAction, { type: "story" }>, "type">) => { setOpen(false); dispatch({ type: "story", ...story }); };
  const everyday = storySteps(0, agent);
  return <Popover open={open} onOpenChange={next => { setOpen(next); setCopied(false); }}>
    <PopoverTrigger className="kbo-key kbo-story"><span>{fault ? FAULTS[fault].name : missing ? `Without ${missing}` : STORIES[way].name}</span><ChevronDown size={16} aria-hidden="true" /></PopoverTrigger>
    <PopoverContent className="kbo-skin kbo-choice" align="end" sideOffset={9} collisionBoundary={within.current} collisionPadding={12} avoidCollisions aria-label="What do you want to see?" onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).querySelector<HTMLElement>('[aria-pressed="true"]')?.focus({ preventScroll: true }); }}>
      <header><Hairlines height={52} count={9} amp={3.8} shift={.1} /><b>What do you want to see?</b></header>
      <div className="kbo-stories"><div>
        <section><h4>Everyday</h4>{STORIES.map((story, at) => <button key={story.name} type="button" aria-pressed={!fault && !missing && at === way} onClick={() => choose({ way: at })}><b>{story.name}</b><small>{story.note}</small><Mini steps={storySteps(at, agent)} /></button>)}</section>
        <section><h4>When something goes wrong</h4>{Object.entries(FAULTS).map(([id, wrong]) => <button key={id} type="button" data-slim="" aria-pressed={id === fault} onClick={() => choose({ fault: id })}><b>{wrong.name}</b><small data-mood={wrong.good ? "back" : "bad"}>{wrong.ends}</small><Mini steps={everyday.slice(0, everyday.findIndex(step => step.id === wrong.at) + 1)} end={wrong.good ? "good" : "bad"} /></button>)}</section>
        <section><h4>When a part is missing</h4>{Object.keys(WITHOUT).map(name => { const { sheet, part } = LOST[name]; return <button key={name} type="button" data-part="" data-place={sheet ?? "outside"} aria-pressed={name === missing} onClick={() => choose({ missing: name })}><span className="kbo-sign"><PartIcon of={part ?? SIGN[sheet!]} agent={agent} size={18} /></span><b>Without {name}</b></button>; })}</section>
      </div>
        <button type="button" data-copy="" onClick={() => { void navigator.clipboard?.writeText(drawingAsText()).then(() => setCopied(true), () => {}); }}><span aria-live="polite">{copied ? "Copied" : "Copy for an LLM"}</span></button></div>
    </PopoverContent>
  </Popover>;
}
