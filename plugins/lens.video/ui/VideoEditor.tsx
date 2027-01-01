import { useEffect, useMemo, useRef, useState } from "react";
import { Film, MessageSquare, Plus, RotateCcw } from "lucide-react";
import {
  useCommentMentions,
  useWholeScreenActive,
  useWholeScreenLeftHosted,
  useWholeScreenRightControls,
  useWholeScreenRightHosted,
  type HandedFile,
  type PluginInteropAPI,
} from "@lens/plugin";
import sampleSource from "../assets/context.webm?inline";
import { detectAudioBeats, measureSound, SOUND_RATE } from "./audio";
import { acceptEdit, committed, cues, recut, replaceNote, type Cut } from "./composition";
import { FPS, shortClock, type Note, type Span } from "./cut";
import { TickIcon } from "./EditorIcons";
import { emptyEffects, type Effects } from "./effects";
import { ExportPopover } from "./ExportPopover";
import { buildEditorMentionControl, useEditors } from "./Handoff";
import {
  addLayer,
  dropClipOntoPictureLayer,
  layerHasContent,
  MIN_SOUND_CLIP_FRAMES,
  moveSoundClip,
  placeSoundClip,
  removeLayer,
  removeSoundClip,
  renameLayer,
  reorderLayer,
  resolveLayerStack,
  setSoundClipFades,
  setSoundClipVolume,
  splitLayerGroups,
  splitSoundClipAt,
  syncLegacyStems,
  toggleLayerHidden,
  toggleLayerMuted,
  trimSoundClipEnd,
  trimSoundClipStart,
  type LayerKind,
  type LayerStack,
  type SoundClip,
  type SoundLibraryItem,
  type TimelineLayer,
} from "./layers";
import { LeftRail, LEFT_TABS } from "./LeftRail";
import { importVideoFile, useMedia, type Media } from "./media";
import type { MixerMetersSnapshot } from "./mixer";
import { PictureStage } from "./PictureStage";
import { RightRail, RIGHT_TABS } from "./RightRail";
import { indexOfSource, lengthOf, mapSpan, sourceFrame, type Sequence } from "./sequence";
import { resolveCuratedSkills, type VideoSkill } from "./skills";
import { loadStems } from "./Stems";
import { Agent, SampleHeader, SceneCover, Storyboard } from "./Storyboard";
import type { VideoStorage } from "./storage";
import { TimelinePane } from "./TimelinePane";
import { useEditorLayout, type RightTab } from "./useEditorLayout";
import { clearVideoBarState, publishVideoBarState } from "./videoHeaderBridge";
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
  paneId?: string;
  projectScope?: string;
  /** A video the person opened with this editor. */
  handedFile?: HandedFile;
  /** Optional initial workspaces for tests; production starts empty when storage has no films. */
  initialProjects?: Workspace[];
};

function useFileDrop(store: VideoStorage | undefined, onAddMedia: (media: Media) => void, handedFile?: HandedFile) {
  const [dragging, setDragging] = useState(false);
  const [dropStatus, setDropStatus] = useState("");
  const dropTask = useRef<AbortController>();
  const dragDepth = useRef(0);

  useEffect(() => () => dropTask.current?.abort(), []);

  const onDragEnter = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  };
  const onDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDragLeave = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (e: React.DragEvent) => {
    dragDepth.current = 0;
    setDragging(false);
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    e.preventDefault();
    if (!store) {
      setDropStatus("Open in Lens to import a film.");
      return;
    }
    void take(file);
  };
  const take = async (file: File | Promise<File>) => {
    if (!store || dropTask.current) return;
    const ctl = (dropTask.current = new AbortController());
    setDropStatus("Importing…");
    try {
      const media = await importVideoFile(await file, store, ctl.signal, setDropStatus);
      if (!ctl.signal.aborted) {
        setDropStatus("");
        onAddMedia(media);
      }
    } catch (err) {
      if (!ctl.signal.aborted) {
        setDropStatus(err instanceof Error ? err.message : "Could not import this file.");
      }
    } finally {
      dropTask.current = undefined;
    }
  };
  // Opened from Files: the same way in as a dropped file, once the import before it is through.
  useEffect(() => {
    if (!store || dropTask.current) return;
    const file = handedFile?.take();
    if (file) void take(file);
  });

  return {
    dragging,
    dropStatus,
    dropHandlers: { onDragEnter, onDragOver, onDragLeave, onDrop },
  };
}

export function VideoEditor(props: Props = {}) {
  const ws = useEditorWorkspace(props.store, props.speechModel, props.initialProjects);
  const [library, setLibrary] = useState(false);
  const [story, setStory] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [selectedAgentName, setSelectedAgentName] = useState("");
  const [selectedSkill, setSelectedSkill] = useState("lens-video");
  const skills = useMemo(
    () => (props.skills?.length ? props.skills : resolveCuratedSkills()),
    [props.skills],
  );
  const storySource = useMedia(props.store, story ? ws.current?.project.media?.id : undefined);

  useEffect(() => {
    if (!props.handedFile) return;
    setLibrary(false);
    setStory(false);
  }, [props.handedFile]);

  if (!ws.ready) return <p role="status">{ws.error || "Opening video projects…"}</p>;

  if (story && ws.current) {
    return (
      <Storyboard
        project={ws.current.project}
        sourceUrl={storySource?.url}
        agentName={selectedAgentName || "Agent"}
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
              <Plus size={15} aria-hidden="true" /> New film
            </button>
          </div>
          {ws.projects.length === 0 ? (
            <p className="lv-hint">No films yet.</p>
          ) : (
            <div className="lv-grid">
              {ws.projects.map(({ project, cut }, i) => (
                <button
                  key={project.id}
                  type="button"
                  className="lv-project"
                  onClick={() => {
                    ws.setIndex(i);
                    setLibrary(false);
                  }}
                >
                  {project.media ? (
                    <div className="lv-cover">{project.media.name}</div>
                  ) : cut.sequence.clips.length > 0 ? (
                    <SceneCover index={0} />
                  ) : (
                    <div className="lv-cover lv-cover-empty">No clip yet</div>
                  )}
                  <span className="lv-row">
                    <b>{project.name}</b>
                    {selectedAgentName && <Agent name={selectedAgentName} />}
                  </span>
                  <span className="lv-row">
                    <span className="lv-status" data-approved={project.approved}>
                      {project.approved ? "Editing" : "Draft"}
                    </span>
                    {lengthOf(cut.sequence) > 0 && <time>{shortClock(lengthOf(cut.sequence))}</time>}
                  </span>
                </button>
              ))}
            </div>
          )}
        </section>
      </div>
    );
  }

  if (!ws.current) {
    return (
      <EmptyEditorShell
        store={props.store}
        paneId={props.paneId}
        error={ws.error}
        onAddMedia={ws.addMedia}
        onNewFilm={ws.createNewProject}
        handedFile={props.handedFile}
      />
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
        setSelectedAgentName(name || "");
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
      soundLibrary={ws.soundLibrary}
      onAddSoundToLibrary={ws.addSoundToLibrary}
      onRemoveSoundFromLibrary={ws.removeSoundFromLibrary}
      onOpenLibrary={() => setLibrary(true)}
      onNewFilm={ws.createNewProject}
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

const EMPTY_SEQUENCE: Sequence = { clips: [], markers: [] };
const EMPTY_PROJECT_STUB = {
  id: "",
  name: "",
  brief: "",
  direction: "",
  storyboard: [] as string[],
  approved: false,
  preset: "Source",
};
const EMPTY_NOTE_STUB: Note = {
  id: 0,
  start: 0,
  end: 0,
  body: "",
  status: "Open",
  revision: 1,
};

function EmptyEditorShell({
  store,
  paneId,
  error,
  onAddMedia,
  onNewFilm,
  handedFile,
}: {
  handedFile?: HandedFile;
  store?: VideoStorage;
  paneId?: string;
  error: string;
  onAddMedia: (media: Media) => void;
  onNewFilm: () => void;
}) {
  const layout = useEditorLayout();
  const wholeScreen = useWholeScreenActive();
  const leftHosted = useWholeScreenLeftHosted("clips");
  const rightHosted = useWholeScreenRightHosted("changes");
  const rightControls = useWholeScreenRightControls();
  const { dragging, dropStatus, dropHandlers } = useFileDrop(store, onAddMedia, handedFile);
  const videoRef = useRef<HTMLVideoElement>(null);
  const rangeFieldRef = useRef<HTMLTextAreaElement>(null);
  const ownerTokenRef = useRef<symbol>(Symbol("empty-video-pane"));
  const paneKey = paneId ?? "";

  useEffect(() => {
    if (!paneKey) return;
    const token = ownerTokenRef.current;
    publishVideoBarState(
      paneKey,
      {
        wholeScreen,
        filmName: "Video",
        hasFilm: false,
        canUndo: false,
        undoLabel: "Undo",
        exportOpen: false,
        onUndo: () => {},
        onToggleExport: () => {},
      },
      token,
    );
  }, [paneKey, wholeScreen]);

  useEffect(() => {
    if (!paneKey) return;
    const token = ownerTokenRef.current;
    return () => clearVideoBarState(paneKey, token);
  }, [paneKey]);

  const selectRightTab = (next: RightTab) => {
    layout.setRightTab(next);
    if (rightHosted) rightControls.openTab(next);
  };
  const emptyMentions = useMemo(
    () => ({
      list: (node: React.ReactNode) => node,
      button: null,
      fieldProps: {},
      handleKeyDown: () => {},
      handleChange: () => {},
    }),
    [],
  );

  return (
    <div
      className="lv-editor lv-shell"
      data-drop={dragging ? "true" : undefined}
      {...dropHandlers}
    >
      {(error || dropStatus) && (
        <p className="lv-banner-err" role="status">
          {error || dropStatus}
        </p>
      )}
      <div
        ref={layout.shellRef}
        className="lv-ed"
        data-empty="1"
        data-ws={wholeScreen ? "1" : undefined}
        data-ws-l={leftHosted ? "1" : undefined}
        data-ws-r={rightHosted ? "1" : undefined}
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

          <span className="lv-g" />

          <button
            type="button"
            className="lv-tool lv-small-only lv-small-right"
            aria-label="Changes and settings"
            aria-pressed={layout.drawer === "right"}
            onClick={() => layout.toggleDrawer("right")}
          >
            <MessageSquare size={16} aria-hidden="true" />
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
            </button>
          ))}
        </div>

        <LeftRail
          wholeScreen={wholeScreen}
          hosted={leftHosted}
          tab={layout.leftTab}
          onTab={layout.setLeftTab}
          store={store}
          duration={0}
          frame={0}
          onAddMedia={onAddMedia}
          onNewFilm={onNewFilm}
          onSelectRange={() => {}}
          onStartResize={(x, el, pid) => layout.startResize("left", x, el, pid)}
        />

        <PictureStage
          empty
          store={store}
          onAddMedia={onAddMedia}
          onNewFilm={onNewFilm}
          sequence={EMPTY_SEQUENCE}
          initialLoop={true}
          frame={0}
          range={{ start: 0, end: 0 }}
          accepted={[]}
          proposalAgentName=""
          proposalOutdated={false}
          compareSplit={50}
          audition="proposed"
          aspectRatio="16 / 9"
          onCompareSplit={() => {}}
          onAcceptProposal={() => {}}
          onKeepBefore={() => {}}
          onAskAgain={() => {}}
          onFrame={() => {}}
          seek={() => {}}
          video={videoRef}
        />

        <RightRail
          empty
          wholeScreen={wholeScreen}
          hosted={rightHosted}
          tab={layout.rightTab}
          onTab={selectRightTab}
          tool={undefined}
          onTool={() => {}}
          waitingCount={0}
          notes={[]}
          selectedNoteId={null}
          draftNote={EMPTY_NOTE_STUB}
          body=""
          onBody={() => {}}
          range={{ start: 0, end: 0 }}
          total={0}
          frame={0}
          revision={1}
          project={EMPTY_PROJECT_STUB}
          sequence={EMPTY_SEQUENCE}
          sourceUrl=""
          effects={emptyEffects()}
          onAdjust={() => {}}
          onSeekRelative={() => {}}
          onOpenNote={() => {}}
          onEditInstruction={() => {}}
          onWholeFilmRange={() => {}}
          onReframe={() => {}}
          onCutSequence={() => {}}
          onApplyCaptions={() => {}}
          onDetectBeats={async () => 0}
          comparing={false}
          audition="proposed"
          onAudition={() => {}}
          speechModel=""
          onSpeechModel={() => {}}
          editors={[]}
          accessDenied={false}
          onAccessDenied={() => {}}
          skills={[]}
          selectedSkill=""
          onSkill={() => {}}
          selectedAgentId=""
          selectedAgentName=""
          onAgent={() => {}}
          onSaveNote={() => {}}
          onSettleNote={() => {}}
          onFlush={async () => {}}
          onPreviewHandoff={() => {}}
          mentions={emptyMentions}
          rangeFieldRef={rangeFieldRef}
          onStartResize={(x, el, pid) => layout.startResize("right", x, el, pid)}
        />

        <TimelinePane
          empty
          notes={[]}
          selectedNoteId={null}
          defaultAgentName=""
          frame={0}
          start={0}
          end={0}
          sequence={EMPTY_SEQUENCE}
          onSequence={() => {}}
          captions={[]}
          beats={[]}
          locked={true}
          snap={true}
          onSnap={() => {}}
          zoom={1}
          onZoom={() => {}}
          onTransition={() => {}}
          onOpenNote={() => {}}
          onSeek={() => {}}
          onRange={() => {}}
        />
      </div>
    </div>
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
  soundLibrary,
  onAddSoundToLibrary,
  onRemoveSoundFromLibrary,
  onOpenLibrary,
  onNewFilm,
  skills,
  selectedAgentId,
  selectedAgentName,
  onAgent,
  selectedSkill,
  onSkill,
  speechModel,
  speechModels,
  onSpeechModel,
  paneId,
  projectScope,
  handedFile,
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
  soundLibrary: SoundLibraryItem[];
  onAddSoundToLibrary: (item: SoundLibraryItem) => void;
  onRemoveSoundFromLibrary: (id: string) => void;
  onOpenLibrary: () => void;
  onNewFilm: () => void;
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
  const hasFootage = Boolean(project.media || sequence.clips.length > 0);
  const isLegacySampleFilm = Boolean(!project.media && sequence.clips.length > 0);
  const layerStack = useMemo(() => resolveLayerStack(project), [project]);
  const soundLayers = useMemo(() => splitLayerGroups(layerStack).soundLayers, [layerStack]);
  const source = useMedia(store, project.media?.id);
  const stemPeaks = useStemWaveforms(store, project.stems, soundLayers, layerStack.soundClips);
  const layout = useEditorLayout();
  const wholeScreen = useWholeScreenActive();
  const leftHosted = useWholeScreenLeftHosted("clips");
  const rightHosted = useWholeScreenRightHosted("changes");
  const rightControls = useWholeScreenRightControls();
  const selectRightTab = (next: RightTab) => {
    layout.setRightTab(next);
    if (rightHosted) rightControls.openTab(next);
  };
  const { dragging, dropStatus, dropHandlers } = useFileDrop(store, addMedia, handedFile);
  const [pendingCut, setPendingCut] = useState<{ next: Cut; count: number }>();
  const [pendingRemoveLayer, setPendingRemoveLayer] = useState<TimelineLayer>();
  const [selectedLayerId, setSelectedLayerId] = useState<string | null>(null);
  const [selectedSoundClipId, setSelectedSoundClipId] = useState<string | null>(null);
  const selectedSoundClip = useMemo(
    () => (layerStack.soundClips ?? []).find((c) => c.id === selectedSoundClipId),
    [layerStack.soundClips, selectedSoundClipId],
  );
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [stagePlaying, setStagePlaying] = useState(false);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const mixerMetersRef = useRef<(() => MixerMetersSnapshot | null) | null>(null);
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
    if (!hasFootage) return;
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
    const len = lengthOf(seq);
    if (len <= 0) return;
    const min = restrict ? range.start : 0;
    const max = restrict ? range.end - 1 : len - 1;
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
    selectRightTab("changes");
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
    selectRightTab("changes");
    requestAnimationFrame(() => rangeFieldRef.current?.focus());
  }

  function handleReframe() {
    const follow = !effects.follow;
    adjust({ ...effects, follow, crop: follow ? "9:16" : undefined }, "Picture");
    if (layout.exportOpen) {
      patch({ project: { ...project, preset: follow ? "Vertical" : "Source" } });
    }
    selectRightTab("look");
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
    selectRightTab("text");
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

  function commitLayers(nextStack: LayerStack, withUndo = false) {
    const nextProject = {
      ...project,
      layers: nextStack,
      stems: syncLegacyStems(nextStack),
    };
    patch({
      project: nextProject,
      revision: revision + 1,
      undoCut: withUndo ? { cut, frame, range, selected, project } : undefined,
      undo: undefined,
    });
  }

  function handleAddLayer(kind: LayerKind) {
    const { stack, layer } = addLayer(layerStack, kind);
    commitLayers(stack, true);
    setSelectedLayerId(layer.id);
    if (kind === "picture") selectRightTab("look");
    else if (kind === "text") selectRightTab("text");
    else selectRightTab("mix");
  }

  function handleSelectLayer(layer: TimelineLayer) {
    setSelectedLayerId(layer.id);
    setSelectedSoundClipId(null);
    if (layer.kind === "picture") selectRightTab("look");
    else if (layer.kind === "text") selectRightTab("text");
    else selectRightTab("mix");
  }

  function resolveSoundTargetLayer(preferredLayerId?: string, category?: string): TimelineLayer | undefined {
    if (preferredLayerId) {
      const explicit = soundLayers.find((l) => l.id === preferredLayerId);
      if (explicit) return explicit;
    }
    const selectedSound = selectedLayerId ? soundLayers.find((l) => l.id === selectedLayerId) : undefined;
    if (selectedSound) return selectedSound;
    if (category) {
      const byCat = soundLayers.find((l) => l.name.toLowerCase() === category.toLowerCase());
      if (byCat) return byCat;
    }
    return soundLayers[0];
  }

  function handlePlaceSound(
    item: Pick<SoundLibraryItem, "mediaId" | "name" | "durationSec" | "category">,
    atFrame = frame,
    preferredLayerId?: string,
  ) {
    const target = resolveSoundTargetLayer(preferredLayerId, item.category);
    if (!target) return;
    const durationFrames = Math.max(MIN_SOUND_CLIP_FRAMES, Math.round(item.durationSec * FPS));
    const placed = placeSoundClip(layerStack, {
      layerId: target.id,
      mediaId: item.mediaId,
      name: item.name,
      atFrame,
      durationFrames,
      sourceDuration: durationFrames,
      timelineTotal: Math.max(total, MIN_SOUND_CLIP_FRAMES),
    });
    if (!placed) return;
    commitLayers(placed.stack, true);
    setSelectedLayerId(target.id);
    setSelectedSoundClipId(placed.clip.id);
    selectRightTab("mix");
  }

  async function handleLoadSoundFile(file: File, placeInFilm: boolean) {
    if (!store) throw new Error("Storage unavailable.");
    if (file.type && !file.type.startsWith("audio/")) throw new Error("Choose a sound file.");
    const durationSec = typeof OfflineAudioContext === "undefined" ? 4 : await measureSound(file, SOUND_RATE);
    const mediaId = await store.putMedia(file);
    const cleanName = file.name.replace(/\.[^.]+$/, "").trim().slice(0, 120) || file.name.slice(0, 120);
    const targetLayer = resolveSoundTargetLayer();
    const item: SoundLibraryItem = {
      id: `sndlib-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
      mediaId,
      name: cleanName,
      durationSec,
      category: targetLayer?.name,
    };
    onAddSoundToLibrary(item);
    if (placeInFilm) {
      handlePlaceSound(item, frame, targetLayer?.id);
    }
  }

  function handleSelectSoundClip(clip: SoundClip | null) {
    if (!clip) {
      setSelectedSoundClipId(null);
      return;
    }
    setSelectedSoundClipId(clip.id);
    setSelectedLayerId(clip.layerId);
    selectRightTab("mix");
  }

  function handleMoveSoundClip(clipId: string, targetStart: number, targetLayerId?: string) {
    const next = moveSoundClip(layerStack, clipId, targetStart, Math.max(total, MIN_SOUND_CLIP_FRAMES), targetLayerId);
    if (next !== layerStack) commitLayers(next, true);
  }

  function handleTrimSoundClipStart(clipId: string, nextStart: number) {
    const next = trimSoundClipStart(layerStack, clipId, nextStart);
    if (next !== layerStack) commitLayers(next, true);
  }

  function handleTrimSoundClipEnd(clipId: string, nextEnd: number) {
    const next = trimSoundClipEnd(layerStack, clipId, nextEnd, Math.max(total, MIN_SOUND_CLIP_FRAMES));
    if (next !== layerStack) commitLayers(next, true);
  }

  function handleSetSoundClipFades(clipId: string, delta: { fadeIn?: number; fadeOut?: number }) {
    const next = setSoundClipFades(layerStack, clipId, delta);
    if (next !== layerStack) commitLayers(next, true);
  }

  function handleSetSoundClipVolume(clipId: string, volume: number) {
    const next = setSoundClipVolume(layerStack, clipId, volume);
    if (next !== layerStack) commitLayers(next, true);
  }

  function handleSplitSoundClip(clipId: string, splitFrame: number) {
    const split = splitSoundClipAt(layerStack, clipId, splitFrame);
    if (!split) return;
    commitLayers(split.stack, true);
    setSelectedSoundClipId(split.rightClip.id);
    setSelectedLayerId(split.rightClip.layerId);
    selectRightTab("mix");
  }

  function handleRemoveSoundClip(clipId: string) {
    const next = removeSoundClip(layerStack, clipId);
    if (next === layerStack) return;
    commitLayers(next, true);
    if (selectedSoundClipId === clipId) setSelectedSoundClipId(null);
  }

  function handleRequestRemoveLayer(layer: TimelineLayer) {
    if (layerHasContent(layerStack, layer.id, marks.captions.length > 0)) {
      setPendingRemoveLayer(layer);
    } else {
      commitLayers(removeLayer(layerStack, layer.id), true);
      if (selectedLayerId === layer.id) setSelectedLayerId(null);
    }
  }

  function handleUndo() {
    if (state.undoCut) {
      const snapshot = state.undoCut;
      layout.setComparing(false);
      patch({
        cut: snapshot.cut,
        frame: snapshot.frame,
        range: snapshot.range,
        selected: snapshot.selected,
        ...(snapshot.project ? { project: snapshot.project } : {}),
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
  const undoLabel = state.undoCut ? "Undo cut" : state.undo ? "Undo accept" : "Undo";
  const ownerTokenRef = useRef<symbol>(Symbol("video-pane"));
  const paneKey = paneId ?? "";
  const undoActionRef = useRef(handleUndo);
  undoActionRef.current = handleUndo;
  const exportToggleRef = useRef(() => layout.setExportOpen(!layout.exportOpen));
  exportToggleRef.current = () => layout.setExportOpen(!layout.exportOpen);

  useEffect(() => {
    if (!paneKey) return;
    publishVideoBarState(
      paneKey,
      {
        wholeScreen,
        filmName: project.name,
        hasFilm: hasFootage,
        canUndo: hasUndo,
        undoLabel,
        exportOpen: layout.exportOpen,
        onUndo: () => undoActionRef.current(),
        onToggleExport: () => exportToggleRef.current(),
      },
      ownerTokenRef.current,
    );
  }, [paneKey, wholeScreen, project.name, hasFootage, hasUndo, undoLabel, layout.exportOpen]);

  useEffect(() => {
    if (!paneKey) return;
    const token = ownerTokenRef.current;
    return () => clearVideoBarState(paneKey, token);
  }, [paneKey]);

  return (
    <div
      className="lv-editor lv-shell"
      data-drop={dragging ? "true" : undefined}
      {...dropHandlers}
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
      {(error || dropStatus) && (
        <p className="lv-banner-err" role="alert">
          {error || dropStatus}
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

      {pendingRemoveLayer && (
        <div className="lv-confirm" role="alertdialog" aria-label={`Remove ${pendingRemoveLayer.name}`}>
          <p>Remove “{pendingRemoveLayer.name}” and its clips? You can undo this.</p>
          <div className="lv-actions">
            <button
              type="button"
              className="lv-key lv-key-main"
              onClick={() => {
                const id = pendingRemoveLayer.id;
                setPendingRemoveLayer(undefined);
                commitLayers(removeLayer(layerStack, id), true);
                if (selectedLayerId === id) setSelectedLayerId(null);
              }}
            >
              Remove
            </button>
            <button type="button" className="lv-key" onClick={() => setPendingRemoveLayer(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div
        ref={layout.shellRef}
        className="lv-ed"
        hidden={!!pendingCut || !!pendingRemoveLayer}
        data-ws={wholeScreen ? "1" : undefined}
        data-ws-l={leftHosted ? "1" : undefined}
        data-ws-r={rightHosted ? "1" : undefined}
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
            disabled={!hasFootage}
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
          wholeScreen={wholeScreen}
          hosted={leftHosted}
          tab={layout.leftTab}
          onTab={layout.setLeftTab}
          store={store}
          sourceUrl={source?.url}
          project={project}
          layerStack={layerStack}
          onChangeLayers={(next) => commitLayers(next, false)}
          soundLibrary={soundLibrary}
          onLoadSoundFile={handleLoadSoundFile}
          onPlaceSound={(item) => handlePlaceSound(item, frame)}
          onRemoveSoundFromLibrary={onRemoveSoundFromLibrary}
          cut={cut}
          duration={total}
          frame={frame}
          onAddMedia={addMedia}
          onNewFilm={onNewFilm}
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
          empty={!hasFootage}
          onAddMedia={addMedia}
          onNewFilm={onNewFilm}
          store={store}
          stems={project.stems}
          layerStack={layerStack}
          media={project.media}
          url={source?.url}
          urlError={source?.error}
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
          mixerMetersRef={mixerMetersRef}
          onPlayingChange={setStagePlaying}
        />

        <RightRail
          empty={!hasFootage}
          wholeScreen={wholeScreen}
          hosted={rightHosted}
          tab={layout.rightTab}
          onTab={selectRightTab}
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
          layerStack={layerStack}
          selectedLayerId={selectedLayerId}
          selectedSoundClip={selectedSoundClip}
          onClearSoundClip={() => setSelectedSoundClipId(null)}
          onChangeSoundClipVolume={handleSetSoundClipVolume}
          onChangeSoundClipFades={handleSetSoundClipFades}
          onSplitSoundClip={handleSplitSoundClip}
          onRemoveSoundClip={handleRemoveSoundClip}
          onRenameLayer={(id, name) => commitLayers(renameLayer(layerStack, id, name), true)}
          onChangeLayers={(next) => commitLayers(next, false)}
          playing={stagePlaying}
          readMixerMeters={() => mixerMetersRef.current?.() ?? null}
          stems={project.stems}
          sequence={sequence}
          sourceUrl={project.media ? (source?.url ?? "") : isLegacySampleFilm ? sampleSource : ""}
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
            if (!hasFootage) return 0;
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
            const audioUrl = project.media ? (source?.url ?? "") : isLegacySampleFilm ? sampleSource : "";
            if (!audioUrl) return 0;
            const found = await detectAudioBeats(audioUrl, range, sequence, musicBuf);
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
          empty={!hasFootage}
          sample={isLegacySampleFilm}
          sourceUrl={source?.url}
          stems={project.stems}
          stemPeaks={stemPeaks}
          layerStack={layerStack}
          selectedLayerId={selectedLayerId}
          selectedSoundClipId={selectedSoundClipId}
          onSelectLayer={handleSelectLayer}
          onSelectSoundClip={handleSelectSoundClip}
          onAddLayer={handleAddLayer}
          onRenameLayer={(id, name) => commitLayers(renameLayer(layerStack, id, name), true)}
          onToggleLayerHidden={(id) => commitLayers(toggleLayerHidden(layerStack, id), true)}
          onToggleLayerMuted={(id) => commitLayers(toggleLayerMuted(layerStack, id), true)}
          onRequestRemoveLayer={handleRequestRemoveLayer}
          onReorderLayer={(srcId, dstId) => commitLayers(reorderLayer(layerStack, srcId, dstId), true)}
          onDropClip={(drop) => {
            const dropped = dropClipOntoPictureLayer(layerStack, drop);
            commitLayers(dropped.stack, true);
            setSelectedLayerId(dropped.layerId);
            selectRightTab("look");
          }}
          onDropSound={(drop) => {
            handlePlaceSound(
              { mediaId: drop.mediaId, name: drop.name, durationSec: drop.durationSec },
              drop.atFrame,
              drop.layerId,
            );
          }}
          onMoveSoundClip={handleMoveSoundClip}
          onTrimSoundClipStart={handleTrimSoundClipStart}
          onTrimSoundClipEnd={handleTrimSoundClipEnd}
          onSetSoundClipFades={handleSetSoundClipFades}
          onSplitSoundClip={handleSplitSoundClip}
          onRemoveSoundClip={handleRemoveSoundClip}
          notes={notes}
          selectedNoteId={selected}
          defaultAgentName={selectedAgentName}
          frame={frame}
          start={range.start}
          end={range.end}
          sequence={sequence}
          onSequence={changeSequence}
          {...marks}
          locked={!hasFootage}
          snap={layout.snap}
          onSnap={layout.setSnap}
          zoom={layout.zoom}
          onZoom={layout.setZoom}
          onTransition={() => {
            selectRightTab("look");
          }}
          onOpenNote={openNote}
          onSeek={(f) => seek(f)}
          onRange={changeRange}
        />

        {hasFootage && (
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
        )}
      </div>
    </div>
  );
}
