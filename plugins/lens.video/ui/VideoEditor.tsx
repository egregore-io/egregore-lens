import { computeWaveformPeaks, detectAudioBeats } from "./audio";
import { loadStems, tracks as stemTracks, type Track } from "./Stems";
import { AudioTools } from "./AudioTools";
import sampleSource from "../assets/context.webm?inline";
import { useLibrary } from "./library";
import { Previous, Output, useRender, type Job } from "./Jobs";
import { ImportMedia, useMedia, type Media } from "./media";
import type { SpeechModelOption, VideoStorage } from "./storage";
import { buildEditorMentionControl, Handoff, Send, useEditors } from "./Handoff";
import { useCommentMentions } from "@/ui/features/comments/CommentMentions";
import { committed, replaceNote } from "./composition";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, Clapperboard, SlidersHorizontal, Plus } from "lucide-react";
import type { PluginInteropAPI } from "@lens/plugin";
import { FPS, timecode, type Note, type Span } from "./cut";
import { Agent, SampleHeader, SampleFooter, SceneCover, Storyboard } from "./Storyboard";
import { Monitor } from "./Monitor";
import { Timeline } from "./Timeline";
import { type Sequence, lengthOf, sourceFrame, indexOfSource, mapSpan } from "./sequence";
import { acceptEdit, cues, initialCut, recut, type Cut } from "./composition";
import { Inspector } from "./Inspector";
import { emptyEffects, type Effects } from "./effects";
import { ProjectPanel, sampleProject, type Project } from "./Project";
import { resolveCuratedSkills, type VideoSkill } from "./skills";
import "./video.css";

const stamp = (span: Span) => timecode(span.start).slice(0, 5) + " – " + timecode(span.end).slice(0, 5);
const tabs = ["Range", "Compare", "Picture", "Sound", "Export"] as const;
type Tab = typeof tabs[number];
const reviewOrder = { Ready: 0, Editing: 1, Open: 2, Done: 3 };

type Props = {
  store?: VideoStorage;
  plugins?: PluginInteropAPI;
  loop?: boolean;
  speechModel?: string;
  onSpeechModel?: (model: string) => void;
  skills?: VideoSkill[];
  projectScope?: string;
};

export type ActivityItem = { at: string; text: string; agent?: string };

function workspace(project: Project, example = false) {
  return {
    project,
    undoCut: undefined as { cut: Cut; frame: number; range: Span; selected: number | null } | undefined,
    job: undefined as Job | undefined,
    outputs: [] as Job[],
    events: [] as ActivityItem[],
    undo: undefined as Cut | undefined,
    revising: null as number | null,
    cut: initialCut(example),
    revision: 1,
    selected: example ? 3 : null as number | null,
    range: { start: 930, end: 1140 },
    frame: 33 * FPS,
    body: example ? "Draw the fork when the narrator says “branch”. Keep voice and music unchanged." : "",
    tab: "Range" as Tab,
  };
}
export type Workspace = ReturnType<typeof workspace>;

function recordEvent(prev: ActivityItem[] | undefined, text: string, agent?: string): ActivityItem[] {
  const at = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return [{ at, text, ...(agent ? { agent } : {}) }, ...(prev ?? [])].slice(0, 20);
}

export function VideoEditor(props: Props = {}) {
  const { projects, setProjects, index, setIndex, ready, error, flush } = useLibrary(props.store, () => [
    workspace(sampleProject(), true),
    workspace({ ...sampleProject(), id: "memory", name: "Agent memory" }),
    workspace({ ...sampleProject(), id: "playback", name: "Playback study" }),
  ]);

  const [library, setLibrary] = useState(false);
  const [story, setStory] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [selectedAgentName, setSelectedAgentName] = useState("Agent");
  const [selectedSkill, setSelectedSkill] = useState("lens-video");
  const [speechModels, setSpeechModels] = useState<SpeechModelOption[]>();
  const [activeSpeechModel, setActiveSpeechModel] = useState(props.speechModel || "openai/whisper-base");
  const skills = useMemo(() => props.skills?.length ? props.skills : resolveCuratedSkills(), [props.skills]);

  useEffect(() => {
    if (!props.store?.speechModels) return;
    let alive = true;
    void props.store.speechModels().then((res) => {
      if (alive && res?.models?.length) setSpeechModels(res.models);
    }).catch(() => {});
    return () => { alive = false; };
  }, [props.store]);

  const current = projects[index];
  const patch = (delta: Partial<Workspace>) => setProjects((all) => all.map((p, i) => i === index ? { ...p, ...delta } : p));
  const storySource = useMedia(props.store, story ? current?.project.media?.id : undefined);
  const jobs = useRender(
    props.store,
    (job) => setProjects((all) => all.map((w, i) => {
      if (i !== index) return w;
      const keepPrev = w.job?.output && w.job.output !== job.output;
      const events = job.status === "complete" && w.job?.status !== "complete"
        ? recordEvent(w.events, `Exported ${w.project.name} v${job.revision}${job.mime === "video/mp4" ? " (.mp4)" : ""}`)
        : w.events;
      return { ...w, job, events, outputs: keepPrev ? [w.job!, ...(w.outputs ?? [])] : (w.outputs ?? []) };
    })),
    current?.job,
  );
  const busy = projects.some((w) => w.job?.status === "provisioning" || w.job?.status === "queued" || w.job?.status === "running");

  function add(media: Media) {
    const w = workspace({
      ...sampleProject(),
      id: crypto.randomUUID(),
      name: media.name,
      media,
      approved: false,
      brief: "Edit " + media.name,
      direction: "Keep source framing and timing.",
      storyboard: [
        "Opening shot of " + media.name,
        "Key moment",
        "Main sequence",
        "Highlight beat",
        "Closing beat",
      ],
    });
    w.cut.sequence = { clips: [{ start: 0, end: media.frames }], markers: [] };
    w.frame = 0;
    w.range = { start: 0, end: Math.min(media.frames, 7 * FPS) };
    w.events = recordEvent([], `Imported ${media.name}`);
    setProjects((all) => [...all, w]);
    setIndex(projects.length);
  }

  if (!ready) return <p role="status">{error || "Opening video projects…"}</p>;
  if (story) return <Storyboard project={current.project} sourceUrl={storySource?.url} agentName={selectedAgentName} change={(project) => patch({ project })} back={() => setStory(false)} />;
  if (library) return <div className="lv-editor">
    <SampleHeader page="Projects" back={() => setLibrary(false)} />
    <section className="lv-library">
      <div className="lv-bar"><h2>Video projects</h2>
        <button className="lv-push lv-primary" onClick={() => {
          const id = crypto.randomUUID();
          setProjects((all) => [...all, workspace({
            ...sampleProject(),
            id,
            approved: false,
            name: "Untitled " + (all.length + 1),
            brief: "",
            direction: "",
            storyboard: sampleProject().storyboard.map(() => ""),
          })]);
          setIndex(projects.length);
          setLibrary(false);
        }}><Plus /> New project</button>
      </div>
      <div className="lv-grid">{projects.map(({ project, cut }, i) =>
        <button key={project.id} className="lv-project" onClick={() => { setIndex(i); setLibrary(false); setStory(!project.approved); }}>
          {project.media ? <div className="lv-cover">{project.media.name}</div> : <SceneCover index={i === 2 ? 3 : i === 1 ? 1 : 0} />}
          <span className="lv-row"><b>{project.name}</b><Agent name={selectedAgentName} /></span>
          <span className="lv-row"><span className="lv-status" data-approved={project.approved}>
            {project.approved ? "Editing" : "Awaiting approval"}</span>
            <time>{timecode(lengthOf(cut.sequence)).slice(0, 5)}</time></span>
        </button>)}</div>
      <section className="lv-recent"><h3>Recent activity</h3>
        {projects.flatMap((w) => (w.events ?? []).map((ev, idx) => ({ ...ev, key: `${w.project.id}-${idx}` }))).length > 0
          ? projects.flatMap((w) => (w.events ?? []).map((ev, idx) => (
            <div className="lv-activity" key={`${w.project.id}-${idx}`}>
              <Agent name={ev.agent || selectedAgentName} />
              <span>{ev.text}</span>
              <small>{ev.at}</small>
            </div>
          ))).slice(0, 8)
          : projects.map(({ project, revision, cut, job }) => <div className="lv-activity" key={project.id}>
            <Agent name={selectedAgentName} />
            <span>{project.name} · {cut.notes.length} range comments{job?.status === "complete" ? " · exported" : ""}</span>
            <small>v{revision}</small>
          </div>)}
      </section>
      <SampleFooter />
    </section>
  </div>;

  return <Editor
    key={current.project.id}
    {...props}
    skills={skills}
    selectedAgentId={selectedAgentId}
    selectedAgentName={selectedAgentName}
    onAgent={(id, name) => { setSelectedAgentId(id); setSelectedAgentName(name || "Agent"); }}
    selectedSkill={selectedSkill}
    onSkill={setSelectedSkill}
    speechModel={activeSpeechModel}
    speechModels={speechModels}
    onSpeechModel={(m) => { setActiveSpeechModel(m); props.onSpeechModel?.(m); }}
    state={current}
    jobs={jobs}
    busy={busy}
    add={add}
    error={error}
    flush={flush}
    mutate={(fn) => setProjects((all) => all.map((w, i) => i === index ? fn(w) : w))}
    patch={patch}
    onStoryboard={() => setStory(true)}
    chooser={<>
      <button aria-label="Projects" onClick={() => setLibrary(true)}><Clapperboard /><b>Video</b></button>
      <ChevronRight />
      <select aria-label="Sample project" value={index} onChange={(e) => setIndex(Number(e.target.value))}>
        {projects.map(({ project }, i) => <option value={i} key={project.id}>{project.name}</option>)}
      </select>
    </>}
  />;
}

function Editor({
  jobs,
  busy,
  add,
  store,
  plugins,
  error,
  flush,
  mutate,
  state,
  patch,
  chooser,
  onStoryboard,
  skills,
  selectedAgentId,
  selectedAgentName,
  onAgent,
  selectedSkill,
  onSkill,
  speechModel,
  speechModels,
  onSpeechModel,
  projectScope,
  loop = true,
}: Props & {
  jobs: ReturnType<typeof useRender>;
  busy: boolean;
  add: (media: Media) => void;
  error: string;
  flush: () => Promise<void>;
  mutate: (fn: (w: Workspace) => Workspace) => void;
  state: Workspace;
  patch: (delta: Partial<Workspace>) => void;
  chooser: React.ReactNode;
  onStoryboard: () => void;
  skills: VideoSkill[];
  selectedAgentId: string;
  selectedAgentName: string;
  onAgent: (id: string, name: string) => void;
  selectedSkill: string;
  onSkill: (skill: string) => void;
  speechModel: string;
  speechModels?: SpeechModelOption[];
  onSpeechModel: (model: string) => void;
}) {
  const { project, cut, revision, selected, body, range, tab, frame } = state;
  const source = useMedia(store, project.media?.id);
  const [stemPeaks, setStemPeaks] = useState<Partial<Record<Track, number[]>>>({});
  const stemIds = stemTracks.map((t) => project.stems?.[t]?.id ?? "").join(":");
  useEffect(() => {
    if (!store || stemIds === "::") { setStemPeaks({}); return; }
    const ctl = new AbortController();
    void loadStems(store, project.stems, ctl.signal).then((bufs) => {
      if (ctl.signal.aborted) return;
      const next: Partial<Record<Track, number[]>> = {};
      for (const t of stemTracks) {
        if (bufs[t]) next[t] = computeWaveformPeaks(bufs[t]!);
      }
      setStemPeaks(next);
    }).catch(() => {});
    return () => ctl.abort();
  }, [store, stemIds]);
  const { notes, sequence } = cut;
  const [tool, setTool] = useState<"Auto captions" | "Cut silences">();
  const [result, setResult] = useState("");
  const [bin, setBin] = useState(false);
  const [help, setHelp] = useState(false);
  const [pending, setPending] = useState<{ next: Cut; count: number }>();
  const video = useRef<HTMLVideoElement>(null);
  const side = useRef<HTMLElement>(null);
  const rangeFieldRef = useRef<HTMLTextAreaElement>(null);
  const activePlugins = store && !error ? plugins : undefined;
  const { editors, accessDenied, setAccessDenied } = useEditors(activePlugins, selectedAgentId, onAgent);
  const mentionControl = useMemo(
    () => buildEditorMentionControl(editors, projectScope),
    [editors, projectScope],
  );
  const mentions = useCommentMentions({
    control: mentionControl,
    value: body,
    onChange: (text) => patch({ body: text }),
    fieldRef: rangeFieldRef,
  });
  useLayoutEffect(() => { if (side.current) side.current.scrollTop = 0; }, [tab, selected, tool]);
  const total = lengthOf(sequence);
  const duration = range.end - range.start;
  const current = notes.find((n) => n.id === selected);
  const ready = current?.status === "Ready" || (current && result) ? current : undefined;
  const proposal = tab === "Compare" ? ready : undefined;
  const editing = tab === "Picture" || tab === "Sound";
  const accepted = useMemo(() => committed(cut), [cut]);
  const marks = useMemo(() => cues(accepted, sequence), [accepted, sequence]);
  const layer = [...cut.layers].reverse().find((n) => !n.clock && n.start === range.start && n.end === range.end);
  const effects = layer?.effects ?? emptyEffects();

  function adjust(e: Effects, group: Effects["groups"][number]) {
    const next: Note = {
      ...range,
      id: -1,
      status: "Done",
      body: "",
      revision,
      effects: { ...e, groups: [...new Set([...e.groups, group])] },
    };
    patch({ undoCut: undefined, undo: undefined, revision: revision + 1, cut: { ...cut, layers: [...cut.layers.filter((n) => n !== layer), next] } });
  }

  function seek(target: number, restrict = !!proposal, seq = sequence) {
    const min = restrict ? range.start : 0;
    const max = restrict ? range.end - 1 : lengthOf(seq) - 1;
    const clamped = Math.max(min, Math.min(max, Math.round(target)));
    patch({ frame: clamped });
    if (video.current) video.current.currentTime = sourceFrame(seq, clamped) / FPS;
  }

  function changeRange(start: number, end: number) {
    if (start === range.start && end === range.end) return;
    setResult("");
    patch({ range: { start, end }, selected: null, revising: null, tab: tab === "Compare" ? "Range" : tab });
    seek(start !== range.start ? start : end - 1, false);
  }

  function open(note: Note) {
    setResult("");
    patch({
      selected: note.id,
      revising: null,
      range: { start: note.start, end: note.end },
      tab: note.status === "Ready" ? "Compare" : "Range",
      body: note.status === "Ready" ? "" : note.body,
    });
    seek(note.cue ?? note.start, false);
  }

  function editInstruction() {
    if (current && current.status !== "Done") patch({ body: body || current.body, revising: current.id });
    switchTab("Range");
    requestAnimationFrame(() => side.current?.querySelector("textarea")?.focus());
  }

  function switchTab(next: Tab) {
    setTool(undefined);
    if (result && next === "Compare") return;
    setResult("");
    if (next === "Compare" && ready) seek(ready.cue ?? ready.start, false);
    patch({ tab: next });
  }

  function quick(label: string) {
    if (label === "Reframe 9:16") {
      const follow = !effects.follow;
      adjust({ ...effects, follow, crop: follow ? "9:16" : "16:9" }, "Picture");
      if (tab === "Export") patch({ project: { ...project, preset: follow ? "Vertical" : "Source" } });
      if (tab === "Range") switchTab("Picture");
      if (frame < range.start || frame >= range.end) seek(range.start, false);
      return;
    }
    if (label === "Auto captions" || label === "Cut silences") {
      video.current?.pause();
      setTool(label);
    }
  }

  function applyCaptions(lines: Array<Span & { text: string }>) {
    const layers = lines.map(({ start, end, text }): Note => ({
      id: -1,
      start,
      end,
      revision,
      status: "Done",
      body: "",
      effects: { ...emptyEffects(), caption: text, groups: ["Captions"] },
    }));
    if (!layers.length) return;
    patch({
      undoCut: { cut, frame, range, selected },
      undo: undefined,
      revision: revision + 1,
      cut: { ...cut, layers: [...cut.layers, ...layers] },
      range: { start: layers[0].start, end: layers[0].end },
      tab: "Sound",
      selected: null,
    });
    seek(layers[0].start, false);
    setTool(undefined);
  }

  const previous = state.revising === current?.id && current?.status !== "Done" ? current : undefined;
  const draft: Note = {
    ...range,
    body: body.trim(),
    id: previous?.id ?? (Math.max(0, ...notes.map((n) => n.id)) + 1),
    replies: previous ? [...(previous.replies ?? []), previous.body].slice(-3) : undefined,
    revision: (previous?.revision ?? 0) + 1,
    status: "Open",
    anchor: { media: project.media?.id ?? "sample", fps: FPS, ...range, revision },
  };

  function save(n: Note) {
    patch({
      undoCut: undefined,
      cut: replaceNote(cut, n),
      selected: n.id,
      revising: null,
      body: "",
      events: recordEvent(state.events, `Range comment ${stamp(n)}: ${n.body.slice(0, 60)}`, n.delivery?.agentName ?? n.agentName),
    });
  }

  function settle(id: number, delivery: NonNullable<Note["delivery"]>) {
    mutate((w) => {
      const note = w.cut.notes.find((n) => n.id === id);
      if (!note || note.delivery?.requestId !== delivery.requestId) return w;
      return { ...w, cut: replaceNote(w.cut, { ...note, delivery, status: delivery.state === "delivered" ? "Editing" : note.status }) };
    });
  }

  function changeSequence(updated: Sequence) {
    const next = recut(cut, updated);
    const removed = cut.notes.length - next.notes.length;
    if (removed) setPending({ next, count: removed });
    else applyCut(next);
  }

  function applyCut(next: Cut) {
    setPending(undefined);
    setResult("");
    const span = mapSpan(sequence, next.sequence, range) ?? { start: 0, end: lengthOf(next.sequence) };
    const target = indexOfSource(next.sequence, sourceFrame(sequence, frame));
    const note = next.notes.find((n) => n.id === selected);
    patch({
      undoCut: { cut, frame, range, selected },
      undo: undefined,
      cut: next,
      revision: revision + 1,
      tab: "Range",
      selected: note?.id ?? null,
      range: note ? { start: note.start, end: note.end } : span,
    });
    seek(target < 0 ? span.start : target, false, next.sequence);
  }

  const activeAgentLabel = proposal?.agentName ?? proposal?.delivery?.agentName ?? current?.delivery?.agentName ?? current?.agentName ?? selectedAgentName;
  const exportInFlight = state.job?.status === "provisioning" || state.job?.status === "running" || state.job?.status === "queued";

  return <div className="lv-editor">
    <div className="lv-head">
      {chooser}
      {state.undoCut && <button onClick={() => {
        const snapshot = state.undoCut!;
        patch({ ...snapshot, revision: revision + 1, tab: "Range", undoCut: undefined, undo: undefined, revising: null });
        seek(snapshot.frame, false, snapshot.cut.sequence);
        setResult("");
      }}>Undo cut</button>}
      {state.undo && <button onClick={() => {
        const last = cut.accepted.at(-1);
        if (!state.undo || last == null) return;
        const n = state.undo.notes.find((x) => x.id === last);
        patch({
          cut: state.undo,
          undo: undefined,
          revision: revision + 1,
          selected: n?.id ?? null,
          range: n ? { start: n.start, end: n.end } : range,
          tab: "Range",
        });
        setResult("");
      }}>Undo accept</button>}
      <button className="lv-push" aria-expanded={help} onClick={() => setHelp(!help)}>
        {project.media ? "Project" : "Sample"} <SlidersHorizontal />
      </button>
    </div>
    {help && <p className="lv-info">{project.media ? "Saved in Video storage · local ffmpeg MP4 export." : "Sample 44-second clip · import your own clip or pick any online agent."}</p>}
    {error && <p role="alert">{error}</p>}
    {pending && <div className="lv-confirm" role="alertdialog" aria-label="Remove footage with comments">
      <p>Removing this footage also removes {pending.count} range {pending.count === 1 ? "comment" : "comments"}.</p>
      <div className="lv-actions">
        <button className="lv-primary" onClick={() => applyCut(pending.next)}>Remove anyway</button>
        <button onClick={() => setPending(undefined)}>Cancel</button>
      </div>
    </div>}
    <div className="lv-studio" hidden={!!pending}>
      <nav className="lv-tabs">
        <button className="lv-media-toggle" aria-pressed={bin} aria-expanded={bin} onClick={() => setBin(!bin)}>Media</button>
        {tabs.map((t) => <button key={t} aria-pressed={!bin && tab === t} disabled={t === "Compare" && !ready}
          onClick={() => { setBin(false); switchTab(t); }}>{t}</button>)}
      </nav>
      <div className="lv-layout">
        <div className="lv-bin" data-open={bin}>
          <ProjectPanel actions={<ImportMedia store={store} add={add} />} tab="Media" store={store} sourceUrl={source?.url} cut={cut} project={project} onStoryboard={onStoryboard} revision={revision} duration={total}
            onChange={(next) => mutate((w) => ({ ...w, project: next, revision: w.revision + 1, undo: undefined, undoCut: undefined }))}
            canSeek={(f) => indexOfSource(sequence, f) >= 0}
            onSeek={(f) => seek(indexOfSource(sequence, f))} />
        </div>
        <div className="lv-work">
          {project.media && !source?.url ? <p role="status">{source?.error || "Opening video…"}</p> : <Monitor
            store={store}
            stems={project.stems}
            media={project.media}
            url={source?.url}
            frame={frame}
            range={range}
            accepted={proposal && result ? accepted.filter((n) => n.id !== proposal.id) : accepted}
            proposal={proposal}
            sequence={sequence}
            initialLoop={loop}
            onFrame={(f) => patch({ frame: f })}
            seek={seek}
            video={video}
          />}
          <div className="lv-bar">
            <b>Range</b><time>{stamp(range)}</time>
            <small className="lv-push">{FPS} fps</small>
          </div>
          <Timeline
            sample={!project.media}
            sourceUrl={source?.url}
            stems={project.stems}
            stemPeaks={stemPeaks}
            onTransition={() => {
              switchTab("Picture");
              requestAnimationFrame(() => side.current?.querySelector<HTMLElement>('[aria-label="Transition"]')?.focus());
            }}
            frame={frame}
            start={range.start}
            end={range.end}
            sequence={sequence}
            onSequence={changeSequence}
            {...marks}
            locked={false}
            onSeek={seek}
            onRange={changeRange}
          />
        </div>
        <aside ref={side}>
          {tool ? <AudioTools
            key={tool + ":" + revision + ":" + range.start + ":" + range.end}
            tool={tool}
            speechModel={speechModel}
            speechModels={speechModels}
            onSpeechModel={onSpeechModel}
            transcribe={store?.transcribe}
            url={project.media ? source?.url ?? "" : sampleSource}
            range={range}
            sequence={sequence}
            onClose={() => setTool(undefined)}
            onCut={(next) => { setTool(undefined); changeSequence(next); }}
            onCaptions={applyCaptions}
          /> : tab === "Export" ? <ProjectPanel
            actions={<div className="lv-actions">
              {exportInFlight ? <button onClick={jobs.cancel}>Cancel export</button> :
                <button className="lv-primary" disabled={!project.approved || busy || !store || !!error} onClick={() => { video.current?.pause(); void jobs.start(state); }}>
                  {state.job?.status === "failed" || state.job?.status === "cancelled" ? "Retry export" : "Queue export"}
                </button>}
              <button onClick={() => quick("Reframe 9:16")}>✧ Reframe 9:16</button>
            </div>}
            output={<>
              {state.job ? <Output job={state.job} store={store} /> : <p>No jobs.</p>}
              {state.outputs?.map((job) => <Previous key={job.output} job={job} store={store} />)}
            </>}
            cut={cut}
            range={range}
            tab={tab}
            project={project}
            onStoryboard={onStoryboard}
            revision={revision}
            duration={total}
            onChange={(p) => patch({ project: p })}
            canSeek={(f) => indexOfSource(sequence, f) >= 0}
            onSeek={(f) => seek(indexOfSource(sequence, f))}
          /> : editing ? <>
            <Inspector
              stems={project.stems}
              width={project.media?.width}
              height={project.media?.height}
              quick={quick}
              start={range.start}
              tab={tab}
              effects={effects}
              duration={duration}
              frame={Math.min(duration - 1, Math.max(0, frame - range.start))}
              onSeek={(f) => seek(range.start + f, true)}
              onChange={adjust}
              onDetectBeats={async () => {
                let musicBuf: AudioBuffer | undefined;
                if (store && project.stems?.Music) {
                  try {
                    const ctl = new AbortController();
                    const bufs = await loadStems(store, { Music: project.stems.Music }, ctl.signal);
                    musicBuf = bufs.Music;
                  } catch { /* fall back to source audio */ }
                }
                const found = await detectAudioBeats(project.media ? (source?.url ?? "") : sampleSource, range, sequence, musicBuf);
                if (found.length) adjust({ ...effects, beats: found }, "Sound");
                return found.length;
              }}
            />
          </> : <>
            <h2>{proposal ? "Review edit" : "Range comment"}</h2>
            <div className="lv-meta" data-review={!!proposal}>
              <time>{stamp(range)}</time>
              <span title="Range editor">{activeAgentLabel}</span>
            </div>
            {proposal ? <>
              <p>“{proposal.anchor ? proposal.body : "Draw the fork when the narrator says branch."}”</p>
              <div className="lv-change"><b>Proposed · v{proposal.revision}</b>
                {proposal.summary ? <p>{proposal.summary}</p> :
                  proposal.anchor ? <p>{proposal.title} {proposal.effects?.caption} {proposal.effects?.groups.includes("Picture") && "Picture adjusted"} {proposal.fork && "Fork at " + timecode(proposal.cue ?? proposal.start)}</p> :
                    <p>Start the fork on the spoken cue at {timecode(proposal.cue ?? proposal.start).slice(0, 5)}. Hold the title above it.</p>}
                <small>{proposal.effects?.groups.includes("Sound") ? "Audio adjusted" : "Voice and music unchanged"} · No timing shift</small>
              </div>
              {!result && <div className="lv-actions">
                <button className="lv-primary" disabled={proposal.base !== revision} onClick={() => {
                  const next = acceptEdit(cut, proposal.id, revision);
                  if (next !== cut) {
                    patch({
                      cut: next,
                      undoCut: undefined,
                      undo: cut,
                      revision: revision + 1,
                      events: recordEvent(state.events, `Accepted range ${stamp(range)} (v${proposal.revision})`, activeAgentLabel),
                    });
                    setResult("Accepted · " + stamp(range));
                  }
                }}>Accept range</button>
                <button onClick={editInstruction}>Send back</button>
                <button onClick={editInstruction}>Edit</button>
              </div>}
              <p role="status">{result || (proposal.base !== revision ? "Cut changed · proposal out of date" : "")}</p>
            </> : <>
              {current?.anchor && current.status === "Open" && !previous && <button onClick={editInstruction}>Edit instruction</button>}
              {current?.replies?.map((r, i) => <p key={i}>{r}</p>)}
              <div className="lv-draft">
                {mentions.list(
                  <textarea
                    ref={rangeFieldRef}
                    aria-label="Range comment"
                    rows={3}
                    maxLength={2000}
                    value={body}
                    {...mentions.fieldProps}
                    onKeyDown={(e) => { mentions.handleKeyDown(e); }}
                    onChange={(e) => {
                      patch({ body: e.target.value });
                      mentions.handleChange(e);
                    }}
                  />,
                )}
                <div className="lv-actions"><small>Selection only</small>
                  {mentions.button}
                  <Send
                    memory={project}
                    plugins={activePlugins}
                    editors={editors}
                    accessDenied={accessDenied}
                    onAccessDenied={setAccessDenied}
                    skills={skills}
                    selectedSkill={selectedSkill}
                    onSkill={onSkill}
                    selectedAgentId={selectedAgentId}
                    onAgent={onAgent}
                    note={draft}
                    revision={revision}
                    project={project.id}
                    save={save}
                    settle={settle}
                    flush={flush}
                  />
                </div>
              </div>
              <div className="lv-tools">
                {["Auto captions", "Cut silences", "Reframe 9:16"].map((label) => <button key={label} onClick={() => quick(label)}>✧ {label}</button>)}
              </div>
              {current?.delivery && current.status !== "Done" && <small role="status">
                {current.delivery.state === "unknown"
                  ? "Delivery unconfirmed · check before resending"
                  : current.delivery.state === "sending"
                    ? "Sending…"
                    : current.status === "Ready"
                      ? "Proposal ready"
                      : `Queued for ${current.delivery.agentName || selectedAgentName}`}
              </small>}
              {current?.anchor && current.status !== "Done" && current.delivery?.state !== "sending" && (
                <Handoff
                  memory={project}
                  key={current.id}
                  plugins={plugins}
                  note={current}
                  revision={revision}
                  project={project.id}
                  skill={selectedSkill}
                  preview={(n) => {
                    mutate((w) => ({ ...w, cut: replaceNote(w.cut, n), tab: n.status === "Ready" ? "Compare" : "Range" }));
                    if (n.status === "Ready") seek(n.cue ?? n.start, false);
                  }}
                />
              )}
            </>}
            <h3>Range comments · {notes.length}</h3>
            {[...notes].sort((a, b) => reviewOrder[a.status] - reviewOrder[b.status]).map((note) => <button key={note.id} className="lv-note" aria-pressed={note.id === selected}
              onClick={() => open(note)}>
              <span>
                <time>{stamp(note)}</time>
                {note.delivery?.state === "delivered" && <Agent name={note.delivery.agentName ?? note.agentName ?? selectedAgentName} />}
                <small data-state={note.status}>{note.status === "Editing" ? "Being edited" : note.status === "Ready" ? (note.anchor ? "Review edit" : "Open") : note.status}</small>
              </span>
              {note.body}
            </button>)}
          </>}
        </aside>
      </div>
      <footer>{store ? "Local library" : "This pane only"}{!project.media && " · Sample · Reference labels are illustrative"}</footer>
    </div>
  </div>;
}
