import { useEffect, useRef, useState } from "react";
import { Check, ChevronRight, Clapperboard, FileText, Lock, SlidersHorizontal } from "lucide-react";
import { Artwork, scenes } from "./Artwork";
import { FPS, shortClock } from "./cut";
import { AgentFace } from "./EditorIcons";
import type { Project } from "./Project";

export function SampleHeader({ page, back }: { page: string; back: () => void }) {
  const [info, setInfo] = useState(false);
  return <>
    <div className="lv-head"><button onClick={back}><Clapperboard /><b>Video</b></button>
      <ChevronRight />{page}
      <button className="lv-push" aria-expanded={info} onClick={() => setInfo(!info)}>Sample <SlidersHorizontal /></button>
    </div>
    {info && <p className="lv-info">Local projects · send only shares the confirmed range brief.</p>}
  </>;
}
export const SampleFooter = () => <footer>Local library · sample projects use the 44-second brief.</footer>;
export const Agent = ({ name = "Editor", seed }: { name?: string; seed?: string }) => (
  <span className="lv-agent-inline">
    <AgentFace name={name} seed={seed} />
    <b>{name}</b>
  </span>
);

const titles = ["Title", "Structure", "Capabilities", "Branching", "Outro"];
const covers = ["Context trees", "Agent memory", "What it gives you", "Branch · Rewind · Replay", "Context trees"];
const subtitles = ["Deterministic context trees for AI agents", "Ordered nodes · Explicit operations · Selector projection", "Layout / Storage / History / Bindings", "", "Open source · v0.0.1"];

export function SceneCover({ index }: { index: number }) {
  return <div className="lv-cover" data-cover={index}>
    {index === 3 ? <svg viewBox="0 0 320 180" aria-hidden="true">
      <path d="M32 91H270 M135 91C183 91 172 57 216 57H270 M135 91C183 91 172 125 216 125H270" fill="none" stroke="currentColor" />
      {[[32, 91], [84, 91], [135, 91], [210, 57], [270, 57], [210, 91], [270, 91], [210, 125], [270, 125]].map(([x, y]) =>
        <circle key={x + "-" + y} cx={x} cy={y} r="3" stroke="currentColor" fill="#0b0e14" />)}
    </svg> : <Artwork source={scenes[index].start} />}
    <strong>{index === 3 ? <><em>Branch</em> · Rewind · Replay</> : covers[index]}<small>{subtitles[index]}</small></strong>
  </div>;
}

const stamp = (frame: number) => shortClock(frame);

function ImportedCover({ url, seconds, name, index, label }: { url?: string; seconds: number; name: string; index: number; label: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    if (!url || !el) return;
    const decoder = document.createElement("video");
    decoder.muted = true;
    decoder.playsInline = true;
    decoder.onloadedmetadata = () => { decoder.currentTime = Math.max(0, seconds); };
    decoder.onseeked = () => {
      el.getContext("2d")?.drawImage(decoder, 0, 0, el.width, el.height);
      decoder.removeAttribute("src");
    };
    decoder.src = url;
    return () => {
      decoder.onloadedmetadata = null;
      decoder.onseeked = null;
      decoder.removeAttribute("src");
      decoder.load();
    };
  }, [url, seconds]);
  return <div className="lv-cover">
    {url && <canvas ref={canvas} width={160} height={90} aria-hidden="true" />}
    <strong>{name}<small>Scene {index + 1} · {label}</small></strong>
  </div>;
}

export function Storyboard({
  project: p,
  sourceUrl,
  agentName,
  change,
  back,
}: {
  project: Project;
  sourceUrl?: string;
  agentName?: string;
  change: (project: Project) => void;
  back: () => void;
}) {
  // Always provide 5 editable scene segments — real divided intervals for imported media, or sample scenes.
  const rows = p.media
    ? Array.from({ length: 5 }, (_, i) => ({
      start: Math.floor(p.media!.frames * i / 5),
      end: i === 4 ? p.media!.frames : Math.floor(p.media!.frames * (i + 1) / 5),
    }))
    : scenes;
  const brief = useRef<HTMLTextAreaElement>(null);
  const revise = (patch: Partial<Project>) => change({ ...p, ...patch, approved: false });
  return <div className="lv-editor">
    <SampleHeader page="Storyboard" back={back} />
    <section className="lv-library">
      <div className="lv-bar"><h2>{p.name}</h2><span className="lv-push"><Agent name={agentName} /></span></div>
      <div className="lv-spec">{stamp(rows[rows.length - 1].end)}　·　{p.media?.width ?? 480} × {p.media?.height ?? 270}　·　{FPS} fps</div>
      <div className="lv-script">
        <section><h3>Storyboard · {rows.length} scenes</h3>
          {rows.map(({ start, end }, i) => <label className="lv-scene" key={i}>
            {p.media ? <ImportedCover url={sourceUrl} seconds={(start + (end - start) / 2) / FPS} name={p.media.name} index={i} label={`${stamp(start)}–${stamp(end)}`} /> : <SceneCover index={i} />}
            <span><time>{stamp(start)} – {stamp(end)}</time><b>{titles[i]}</b>
              <textarea rows={1} aria-label={titles[i]} maxLength={500} value={p.storyboard[i] ?? ""} placeholder="Scene description"
                onChange={(e) => revise({ storyboard: rows.map((_, j) => j === i ? e.target.value : (p.storyboard[j] ?? "")) })} />
            </span>
          </label>)}
        </section>
        <aside>
          <h3>Brief</h3>
          <textarea ref={brief} rows={3} aria-label="Brief" maxLength={2000} placeholder="Project brief" value={p.brief} onChange={(e) => revise({ brief: e.target.value })} />
          <button className="lv-agent" onClick={() => brief.current?.focus()}><FileText />Source brief</button>
          <h3>Direction</h3>
          <div className="lv-swatches" aria-hidden="true"><i /><i /><i /><i /></div>
          <textarea rows={2} aria-label="Direction" maxLength={1000} placeholder="Direction" value={p.direction} onChange={(e) => revise({ direction: e.target.value })} />
          <Agent name={agentName} /> <small>From project memory</small>
          <h3>Approval</h3>
          <span className="lv-status" data-approved={p.approved}>{p.approved ? "Approved" : "Awaiting approval"}</span>
          <p>Approve the direction and all scenes before a render can start. Changes reopen approval.</p>
          <div className="lv-actions">
            <button className="lv-primary" disabled={p.approved || !p.brief.trim() || !p.direction.trim() || rows.some((_, i) => !(p.storyboard[i] ?? "").trim())}
              onClick={() => change({ ...p, approved: true })}><Check />Approve both</button>
            <button onClick={() => { revise({}); brief.current?.focus(); }}>Request changes</button>
          </div>
          {!p.approved && <button disabled><Lock />Render locked</button>}
        </aside>
      </div>
      <SampleFooter />
    </section>
  </div>;
}
