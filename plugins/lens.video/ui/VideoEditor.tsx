import { useEffect, useMemo, useRef, useState } from "react";
import { Film, MessageSquare, Plus, RotateCcw } from "lucide-react";
import { useCommentMentions, type PluginInteropAPI } from "@lens/plugin";
import sampleSource from "../assets/context.webm?inline";
import { detectAudioBeats } from "./audio";
import { acceptEdit, committed, cues, recut, replaceNote, type Cut } from "./composition";
import { FPS, shortClock, type Note, type Span } from "./cut";
import { TickIcon } from "./EditorIcons";
import { emptyEffects, type Effects } from "./effects";
import { ExportPopover } from "./ExportPopover";
import { buildEditorMentionControl, useEditors } from "./Handoff";
import { LeftRail, LEFT_TABS } from "./LeftRail";
import { useMedia } from "./media";
import { PictureStage } from "./PictureStage";
import { RightRail, RIGHT_TABS } from "./RightRail";
import { indexOfSource, lengthOf, mapSpan, sourceFrame, type Sequence } from "./sequence";
import { resolveCuratedSkills, type VideoSkill } from "./skills";
import { loadStems } from "./Stems";
import { Agent, SampleFooter, SampleHeader, SceneCover, Storyboard } from "./Storyboard";
import type { VideoStorage } from "./storage";
import { TimelinePane } from "./TimelinePane";
import { useEditorLayout } from "./useEditorLayout";
import {
  recordActivityEvent,
  useEditorWorkspace,
  useStemWaveforms,
  type ActivityItem,
  type Workspace,
} from "./useEditorWorkspace";
import "./video.css";

export type { ActivityItem, Workspace };

const stamp = (span: Span) => `${shortClock(span.start)} – ${shortClock(span.end)}`;

type Props = {
  store?: VideoStorage;
  plugins?: PluginInteropAPI;
  loop?: boolean;
  speechModel?: string;
  onSpeechModel?: (model: string) => void;
  skills?: VideoSkill[];
  projectScope?: string;
};

export function VideoEditor(props: Props = {}) {
  const ws = useEditorWorkspace(props.store, props.speechModel);
  const [library, setLibrary] = useState(false);
  const [story, setStory] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [selectedAgentName, setSelectedAgentName] = useState("Agent");
  const [selectedSkill, setSelectedSkill] = useState("lens-video");
  const skills = useMemo(
    () => (props.skills?.length ? props.skills : resolveCuratedSkills()),
    [props.skills],
  );
  const storySource = useMedia(props.store, story ? ws.current?.project.media?.id : undefined);

  if (!ws.ready) return <p role="status">{ws.error || "Opening video projects…"}</p>;

  if (story) {
    return (
      <Storyboard
        project={ws.current.project}
        sourceUrl={storySource?.url}
        agentName={selectedAgentName}
        change={(project) => ws.patch({ project })}
        back={() => setStory(false)}
      />
    );
  }

  if (library) {
    return (
      <div className="lv-editor">
        <SampleHeader page="Projects" back={() => setLibrary(false)} />
        <section className="lv-library">
          <div className="lv-bar">
            <h2>Video projects</h2>
            <button
              type="button"
              className="lv-key lv-key-main lv-push"
              onClick={() => {
                ws.createNewProject();
                setLibrary(false);
              }}
            >
              <Plus size={15} aria-hidden="true" /> New project
            </button>
          </div>
          <div className="lv-grid">
            {ws.projects.map(({ project, cut }, i) => (
              <button
                key={project.id}
                type="button"
                className="lv-project"
                onClick={() => {
                  ws.setIndex(i);
                  setLibrary(false);
                  setStory(!project.approved);
                }}
              >
                {project.media ? (
                  <div className="lv-cover">{project.media.name}</div>
                ) : (
                  <SceneCover index={i === 2 ? 3 : i === 1 ? 1 : 0} />
                )}
                <span className="lv-row">
                  <b>{project.name}</b>
                  <Agent name={selectedAgentName} />
                </span>
                <span className="lv-row">
                  <span className="lv-status" data-approved={project.approved}>
                    {project.approved ? "Editing" : "Awaiting approval"}
                  </span>
                  <time>{shortClock(lengthOf(cut.sequence))}</time>
                </span>
              </button>
            ))}
          </div>
          <section className="lv-recent">
            <h3>Recent activity</h3>
            {ws.projects.flatMap((w) =>
              (w.events ?? []).map((ev, idx) => ({ ...ev, key: `${w.project.id}-${idx}` })),
            ).length > 0
              ? ws.projects
                  .flatMap((w) =>
                    (w.events ?? []).map((ev, idx) => (
                      <div className="lv-activity" key={`${w.project.id}-${idx}`}>
                        <Agent name={ev.agent || selectedAgentName} />
                        <span>{ev.text}</span>
                        <small>{ev.at}</small>
                      </div>
                    )),
                  )
                  .slice(0, 8)
              : ws.projects.map(({ project, revision, cut, job }) => (
                  <div className="lv-activity" key={project.id}>
                    <Agent name={selectedAgentName} />
                    <span>
                      {project.name} · {cut.notes.length} range comments
                      {job?.status === "complete" ? " · exported" : ""}
                    </span>
                    <small>v{revision}</small>
                  </div>
                ))}
          </section>
          <SampleFooter />
        </section>
      </div>
    );
  }

  return (
    <EditorStudio
      key={ws.current.project.id}
      {...props}
      skills={skills}
      selectedAgentId={selectedAgentId}
      selectedAgentName={selectedAgentName}
      onAgent={(id, name) => {
        setSelectedAgentId(id);
        setSelectedAgentName(name || "Agent");
      }}
      selectedSkill={selectedSkill}
      onSkill={setSelectedSkill}
      speechModel={ws.activeSpeechModel}
      speechModels={ws.speechModels}
      onSpeechModel={(m) => {
        ws.setActiveSpeechModel(m);
        props.onSpeechModel?.(m);
      }}
      projects={ws.projects}
      projectIndex={ws.index}
      onSelectProject={ws.setIndex}
      onOpenLibrary={() => setLibrary(true)}
      state={ws.current}
      jobs={ws.jobs}
      busy={ws.busy}
      addMedia={ws.addMedia}
      error={ws.error}
      flush={ws.flush}
      mutate={ws.mutate}
      patch={ws.patch}
    />
  );
}

function EditorStudio({
  jobs,
  busy,
  addMedia,
  store,
  plugins,
  error,
  flush,
  mutate,
  state,
  patch,
  projects,
  projectIndex,
  onSelectProject,
  onOpenLibrary,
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
  jobs: ReturnType<typeof useEditorWorkspace>["jobs"];
  busy: boolean;
  addMedia: ReturnType<typeof useEditorWorkspace>["addMedia"];
  error: string;
  flush: () => Promise<void>;
  mutate: (fn: (w: Workspace) => Workspace) => void;
  state: Workspace;
  patch: (delta: Partial<Workspace>) => void;
  projects: Workspace[];
  projectIndex: number;
  onSelectProject: (index: number) => void;
  onOpenLibrary: () => void;
  skills: VideoSkill[];
  selectedAgentId: string;
  selectedAgentName: string;
  onAgent: (id: string, name: string) => void;
  selectedSkill: string;
  onSkill: (skill: string) => void;
  speechModel: string;
  speechModels?: ReturnType<typeof useEditorWorkspace>["speechModels"];
  onSpeechModel: (model: string) => void;
}) {
  const { project, cut, revision, selected, body, range, frame } = state;
  const { notes, sequence } = cut;
  const source = useMedia(store, project.media?.id);
  const stemPeaks = useStemWaveforms(store, project.stems);
  const layout = useEditorLayout();
  const [pendingCut, setPendingCut] = useState<{ next: Cut; count: number }>();
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const rangeFieldRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!projectMenuOpen) return;
    const onDown = (ev: MouseEvent) => {
      if (!projectMenuRef.current?.contains(ev.target as Node)) setProjectMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [projectMenuOpen]);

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

  const total = lengthOf(sequence);
  const current = notes.find((n) => n.id === selected);
  const readyNote = current?.status === "Ready" ? current : undefined;
  const proposal = layout.comparing ? readyNote : undefined;
  const accepted = useMemo(() => committed(cut), [cut]);
  const marks = useMemo(() => cues(accepted, sequence), [accepted, sequence]);
  const layer = [...cut.layers]
    .reverse()
    .find((n) => !n.clock && n.start === range.start && n.end === range.end);
  const effects = layer?.effects ?? emptyEffects();
  const waitingCount = notes.filter((n) => n.status === "Ready").length;

  function adjust(nextEffects: Effects, group: Effects["groups"][number]) {
    const nextLayer: Note = {
      ...range,
      id: -1,
      status: "Done",
      body: "",
      revision,
      effects: { ...nextEffects, groups: [...new Set([...nextEffects.groups, group])] },
    };
    patch({
      undoCut: undefined,
      undo: undefined,
      revision: revision + 1,
      cut: { ...cut, layers: [...cut.layers.filter((n) => n !== layer), nextLayer] },
    });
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
    layout.setComparing(false);
    patch({ range: { start, end }, selected: null, revising: null });
    seek(start !== range.start ? start : end - 1, false);
  }

  function openNote(note: Note) {
    const isReady = note.status === "Ready";
    layout.setRightTab("changes");
    layout.setDrawer("");
    layout.setComparing(isReady);
    patch({
      selected: note.id,
      revising: null,
      range: { start: note.start, end: note.end },
      body: isReady ? "" : note.body,
    });
    seek(note.cue ?? note.start, false);
  }

  function editInstruction() {
    if (current && current.status !== "Done") {
      patch({ body: body || current.body, revising: current.id });
    }
    layout.setComparing(false);
    layout.setRightTab("changes");
    requestAnimationFrame(() => rangeFieldRef.current?.focus());
  }

  function handleReframe() {
    const follow = !effects.follow;
    adjust({ ...effects, follow, crop: follow ? "9:16" : undefined }, "Picture");
    if (layout.exportOpen) {
      patch({ project: { ...project, preset: follow ? "Vertical" : "Source" } });
    }
    layout.setRightTab("look");
    if (frame < range.start || frame >= range.end) seek(range.start, false);
  }

  function applyCaptions(lines: Array<Span & { text: string }>) {
    const layers = lines.map(
      ({ start, end, text }): Note => ({
        id: -1,
        start,
        end,
        revision,
        status: "Done",
        body: "",
        effects: { ...emptyEffects(), caption: text, groups: ["Captions"] },
      }),
    );
    if (!layers.length) return;
    patch({
      undoCut: { cut, frame, range, selected },
      undo: undefined,
      revision: revision + 1,
      cut: { ...cut, layers: [...cut.layers, ...layers] },
      range: { start: layers[0].start, end: layers[0].end },
      selected: null,
    });
    layout.setRightTab("text");
    layout.setTool(undefined);
    seek(layers[0].start, false);
  }

  const previous = state.revising === current?.id && current?.status !== "Done" ? current : undefined;
  const draft: Note = {
    ...range,
    body: body.trim(),
    id: previous?.id ?? Math.max(0, ...notes.map((n) => n.id)) + 1,
    replies: previous ? [...(previous.replies ?? []), previous.body].slice(-3) : undefined,
    revision: (previous?.revision ?? 0) + 1,
    status: "Open",
    anchor: { media: project.media?.id ?? "sample", fps: FPS, ...range, revision },
  };

  function saveNote(n: Note) {
    patch({
      undoCut: undefined,
      cut: replaceNote(cut, n),
      selected: n.id,
      revising: null,
      body: "",
      events: recordActivityEvent(
        state.events,
        `Range comment ${stamp(n)}: ${n.body.slice(0, 60)}`,
        n.delivery?.agentName ?? n.agentName,
      ),
    });
  }

  function settleNote(id: number, delivery: NonNullable<Note["delivery"]>) {
    mutate((w) => {
      const note = w.cut.notes.find((n) => n.id === id);
      if (!note || note.delivery?.requestId !== delivery.requestId) return w;
      return {
        ...w,
        cut: replaceNote(w.cut, {
          ...note,
          delivery,
          status: delivery.state === "delivered" ? "Editing" : note.status,
        }),
      };
    });
  }

  function changeSequence(updated: Sequence) {
    const next = recut(cut, updated);
    const removed = cut.notes.length - next.notes.length;
    if (removed) setPendingCut({ next, count: removed });
    else applyCut(next);
  }

  function applyCut(next: Cut) {
    setPendingCut(undefined);
    layout.setComparing(false);
    const span = mapSpan(sequence, next.sequence, range) ?? { start: 0, end: lengthOf(next.sequence) };
    const target = indexOfSource(next.sequence, sourceFrame(sequence, frame));
    const note = next.notes.find((n) => n.id === selected);
    patch({
      undoCut: { cut, frame, range, selected },
      undo: undefined,
      cut: next,
      revision: revision + 1,
      selected: note?.id ?? null,
      range: note ? { start: note.start, end: note.end } : span,
    });
    seek(target < 0 ? span.start : target, false, next.sequence);
  }

  function handleUndo() {
    if (state.undoCut) {
      const snapshot = state.undoCut;
      layout.setComparing(false);
      patch({
        ...snapshot,
        revision: revision + 1,
        undoCut: undefined,
        undo: undefined,
        revising: null,
      });
      seek(snapshot.frame, false, snapshot.cut.sequence);
    } else if (state.undo) {
      const last = cut.accepted.at(-1);
      if (last == null) return;
      const n = state.undo.notes.find((x) => x.id === last);
      layout.setComparing(false);
      patch({
        cut: state.undo,
        undo: undefined,
        revision: revision + 1,
        selected: n?.id ?? null,
        range: n ? { start: n.start, end: n.end } : range,
      });
    }
  }

  const activeAgentLabel =
    proposal?.agentName ??
    proposal?.delivery?.agentName ??
    current?.delivery?.agentName ??
    current?.agentName ??
    selectedAgentName;

  const aspectRatio =
    effects.crop === "1:1"
      ? "1 / 1"
      : effects.crop === "9:16"
        ? "9 / 16"
        : effects.crop === "16:9"
          ? "16 / 9"
          : project.media
            ? `${project.media.width} / ${project.media.height}`
            : "16 / 9";

  const hasUndo = Boolean(state.undoCut || state.undo);

  return (
    <div
      className="lv-editor lv-shell"
      onClick={(e) => {
        if (
          layout.exportOpen &&
          !(e.target as HTMLElement).closest(".lv-pop") &&
          !(e.target as HTMLElement).closest('[data-act="export"]')
        ) {
          layout.setExportOpen(false);
        }
      }}
    >
      {error && (
        <p className="lv-banner-err" role="alert">
          {error}
        </p>
      )}

      {pendingCut && (
        <div className="lv-confirm" role="alertdialog" aria-label="Remove footage with comments">
          <p>
            Removing this footage also removes {pendingCut.count} range{" "}
            {pendingCut.count === 1 ? "comment" : "comments"}.
          </p>
          <div className="lv-actions">
            <button type="button" className="lv-key lv-key-main" onClick={() => applyCut(pendingCut.next)}>
              Remove anyway
            </button>
            <button type="button" className="lv-key" onClick={() => setPendingCut(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div
        ref={layout.shellRef}
        className="lv-ed"
        hidden={!!pendingCut}
        data-l={layout.leftOpen ? "1" : "0"}
        data-r={layout.rightOpen ? "1" : "0"}
        data-open={layout.drawer}
        style={
          {
            "--lv-l": `${layout.leftWidth}px`,
            "--lv-r": `${layout.rightWidth}px`,
          } as React.CSSProperties
        }
      >
        <div className="lv-topbar" aria-hidden="true" />

        <div className="lv-h lv-hl" role="tablist" aria-label="Film materials tabs">
          {LEFT_TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="lv-tab"
              role="tab"
              aria-selected={layout.leftTab === item.id}
              onClick={() => layout.setLeftTab(item.id)}
            >
              {item.label}
            </button>
          ))}
          <span className="lv-g" />
        </div>

        <div className="lv-h lv-hm">
          <button
            type="button"
            className="lv-tool lv-small-only"
            aria-label="Clips, sound and plan"
            aria-pressed={layout.drawer === "left"}
            onClick={() => layout.toggleDrawer("left")}
          >
            <Film size={16} aria-hidden="true" />
          </button>

          <div ref={projectMenuRef} className="lv-film-identity lv-menu-anchor">
            <button
              type="button"
              className="lv-film-name"
              aria-haspopup="menu"
              aria-expanded={projectMenuOpen}
              title="Switch film or open projects"
              onClick={() => setProjectMenuOpen((v) => !v)}
            >
              {project.name}
            </button>
            {projectMenuOpen && (
              <div className="lv-menu lv-menu-down" role="menu" aria-label="Films">
                {projects.map(({ project: proj }, i) => (
                  <button
                    key={proj.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={i === projectIndex}
                    onClick={() => {
                      onSelectProject(i);
                      setProjectMenuOpen(false);
                    }}
                  >
                    <span className="lv-menu-label">{proj.name}</span>
                    {i === projectIndex && <TickIcon size={13} />}
                  </button>
                ))}
                <div className="lv-menu-sep" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setProjectMenuOpen(false);
                    onOpenLibrary();
                  }}
                >
                  All projects…
                </button>
              </div>
            )}
          </div>

          <span className="lv-g" />

          <button
            type="button"
            className="lv-tool"
            aria-label={state.undoCut ? "Undo cut" : state.undo ? "Undo accept" : "Undo"}
            title={state.undoCut ? "Undo cut" : state.undo ? "Undo accept" : "Undo"}
            disabled={!hasUndo}
            onClick={handleUndo}
          >
            <RotateCcw size={15} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="lv-tool lv-small-only lv-small-right"
            aria-label="Changes and settings"
            aria-pressed={layout.drawer === "right"}
            onClick={() => layout.toggleDrawer("right")}
          >
            <MessageSquare size={16} aria-hidden="true" />
            {waitingCount > 0 && <span className="lv-badge">{waitingCount}</span>}
          </button>

          <button
            type="button"
            className="lv-key lv-key-main"
            data-act="export"
            aria-expanded={layout.exportOpen}
            onClick={() => layout.setExportOpen(!layout.exportOpen)}
          >
            Export
          </button>
        </div>

        <div className="lv-h lv-hr" role="tablist" aria-label="Inspector tabs">
          {RIGHT_TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="lv-tab"
              role="tab"
              aria-selected={layout.rightTab === item.id}
              onClick={() => layout.setRightTab(item.id)}
            >
              {item.label}
              {item.id === "changes" && waitingCount > 0 && (
                <>
                  {" "}
                  <span className="lv-badge">{waitingCount}</span>
                </>
              )}
            </button>
          ))}
        </div>

        <LeftRail
          tab={layout.leftTab}
          onTab={layout.setLeftTab}
          store={store}
          sourceUrl={source?.url}
          project={project}
          cut={cut}
          duration={total}
          frame={frame}
          onAddMedia={addMedia}
          onChangeProject={(next) =>
            mutate((w) => ({
              ...w,
              project: next,
              revision: w.revision + 1,
              undo: undefined,
              undoCut: undefined,
            }))
          }
          onSelectRange={(a, b) => {
            changeRange(a, b);
            layout.setDrawer("");
          }}
          onStartResize={(x, el, pid) => layout.startResize("left", x, el, pid)}
        />

        <PictureStage
          store={store}
          stems={project.stems}
          media={project.media}
          url={source?.url}
          sequence={sequence}
          initialLoop={loop}
          frame={frame}
          range={range}
          accepted={accepted}
          proposal={proposal}
          proposalAgentName={activeAgentLabel}
          proposalOutdated={Boolean(proposal && proposal.base !== revision)}
          compareSplit={layout.compareSplit}
          audition={layout.audition}
          aspectRatio={aspectRatio}
          onCompareSplit={layout.setCompareSplit}
          onAcceptProposal={() => {
            if (!proposal || proposal.base !== revision) return;
            const next = acceptEdit(cut, proposal.id, revision);
            if (next !== cut) {
              patch({
                cut: next,
                undoCut: undefined,
                undo: cut,
                revision: revision + 1,
                events: recordActivityEvent(
                  state.events,
                  `Accepted range ${stamp(range)} (v${proposal.revision})`,
                  activeAgentLabel,
                ),
              });
              layout.setComparing(false);
            }
          }}
          onKeepBefore={() => {
            layout.setComparing(false);
          }}
          onAskAgain={editInstruction}
          onFrame={(f) => patch({ frame: f })}
          seek={(f) => seek(f)}
          video={video}
        />

        <RightRail
          tab={layout.rightTab}
          onTab={layout.setRightTab}
          tool={layout.tool}
          onTool={layout.setTool}
          waitingCount={waitingCount}
          notes={notes}
          selectedNoteId={selected}
          currentNote={current}
          previousNote={previous}
          draftNote={draft}
          body={body}
          onBody={(text) => patch({ body: text })}
          range={range}
          total={total}
          frame={frame}
          revision={revision}
          project={project}
          stems={project.stems}
          sequence={sequence}
          sourceUrl={project.media ? (source?.url ?? "") : sampleSource}
          effects={effects}
          onAdjust={adjust}
          onSeekRelative={(f) => seek(range.start + f, true)}
          onOpenNote={openNote}
          onEditInstruction={editInstruction}
          onWholeFilmRange={() => changeRange(0, total)}
          onReframe={handleReframe}
          onCutSequence={changeSequence}
          onApplyCaptions={applyCaptions}
          onDetectBeats={async () => {
            let musicBuf: AudioBuffer | undefined;
            if (store && project.stems?.Music) {
              try {
                const ctl = new AbortController();
                const bufs = await loadStems(store, { Music: project.stems.Music }, ctl.signal);
                musicBuf = bufs.Music;
              } catch {
                /* fall back to source audio */
              }
            }
            const found = await detectAudioBeats(
              project.media ? (source?.url ?? "") : sampleSource,
              range,
              sequence,
              musicBuf,
            );
            if (found.length) adjust({ ...effects, beats: found }, "Sound");
            return found.length;
          }}
          comparing={Boolean(proposal)}
          audition={layout.audition}
          onAudition={layout.setAudition}
          speechModel={speechModel}
          speechModels={speechModels}
          onSpeechModel={onSpeechModel}
          transcribe={store?.transcribe}
          plugins={plugins}
          activePlugins={activePlugins}
          editors={editors}
          accessDenied={accessDenied}
          onAccessDenied={setAccessDenied}
          skills={skills}
          selectedSkill={selectedSkill}
          onSkill={onSkill}
          selectedAgentId={selectedAgentId}
          selectedAgentName={selectedAgentName}
          onAgent={onAgent}
          onSaveNote={saveNote}
          onSettleNote={settleNote}
          onFlush={flush}
          onPreviewHandoff={(n) => {
            mutate((w) => ({ ...w, cut: replaceNote(w.cut, n) }));
            if (n.status === "Ready") {
              layout.setComparing(true);
              seek(n.cue ?? n.start, false);
            }
          }}
          mentions={mentions}
          rangeFieldRef={rangeFieldRef}
          onStartResize={(x, el, pid) => layout.startResize("right", x, el, pid)}
        />

        <TimelinePane
          sample={!project.media}
          sourceUrl={source?.url}
          stems={project.stems}
          stemPeaks={stemPeaks}
          notes={notes}
          selectedNoteId={selected}
          defaultAgentName={selectedAgentName}
          frame={frame}
          start={range.start}
          end={range.end}
          sequence={sequence}
          onSequence={changeSequence}
          {...marks}
          locked={false}
          snap={layout.snap}
          onSnap={layout.setSnap}
          zoom={layout.zoom}
          onZoom={layout.setZoom}
          onTransition={() => {
            layout.setRightTab("look");
          }}
          onOpenNote={openNote}
          onSeek={(f) => seek(f)}
          onRange={changeRange}
        />

        <ExportPopover
          open={layout.exportOpen}
          project={project}
          cut={cut}
          range={range}
          duration={total}
          job={state.job}
          outputs={state.outputs}
          showAllOutputs={layout.showAllOutputs}
          onShowAllOutputs={layout.setShowAllOutputs}
          busy={busy}
          store={store}
          error={error}
          onChange={(p) => patch({ project: p })}
          onStartExport={() => {
            video.current?.pause();
            void jobs.start(state);
          }}
          onCancelExport={jobs.cancel}
          onOpenStoryboard={() => {
            layout.setExportOpen(false);
            layout.setLeftTab("plan");
          }}
        />
      </div>
    </div>
  );
}
