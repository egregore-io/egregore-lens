import { useLayoutEffect, useRef } from "react";
import { Check, X } from "lucide-react";
import { Textarea, WholeScreenRightTab, type PluginInteropAPI } from "@lens/plugin";
import { AudioTools } from "./AudioTools";
import { ChannelMixer, WholeFilmDial } from "./ChannelMixer";
import { shortClock, timecode, type Note, type Span } from "./cut";
import { AgentFace } from "./EditorIcons";
import { keyAt, valueAt, type Effects, type Key } from "./effects";
import { Handoff, Send } from "./Handoff";
import type { EditorAgent } from "./dispatch";
import {
  resolveSoundChannel,
  setMasterDb,
  splitLayerGroups,
  toggleLayerMuted,
  toggleLayerSolo,
  updateSoundChannel,
  upsertTextLayerClip,
  type LayerStack,
  type SoundClip,
} from "./layers";
import type { MixerMetersSnapshot } from "./mixer";
import type { Project } from "./Project";
import type { Sequence } from "./sequence";
import type { VideoSkill } from "./skills";
import type { Stems } from "./Stems";
import type { SpeechModelOption, VideoStorage } from "./storage";
import type { ActiveTool, RightTab } from "./useEditorLayout";

export const RIGHT_TABS: ReadonlyArray<{ id: RightTab; label: string }> = [
  { id: "changes", label: "Changes" },
  { id: "look", label: "Look" },
  { id: "text", label: "Text" },
  { id: "mix", label: "Mixer" },
];

const REVIEW_ORDER: Record<Note["status"], number> = { Ready: 0, Editing: 1, Open: 2, Done: 3 };
const stamp = (span: Span) => `${shortClock(span.start)} to ${shortClock(span.end)}`;

const SHAPES: ReadonlyArray<{ crop: string; label: string; w: number; h: number }> = [
  { crop: "16:9", label: "Wide", w: 16, h: 9 },
  { crop: "1:1", label: "Square", w: 11, h: 11 },
  { crop: "9:16", label: "Upright", w: 8, h: 14 },
];

const SPEEDS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0.5, label: "½×" },
  { value: 0.75, label: "¾×" },
  { value: 1, label: "1×" },
  { value: 1.5, label: "1½×" },
  { value: 2, label: "2×" },
];

const CAPTION_MODES: ReadonlyArray<{ value: string; label: string }> = [
  { value: "Single line", label: "One line" },
  { value: "Two lines", label: "Two lines" },
  { value: "Word by word", label: "Word by word" },
];

const TITLE_PRESETS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "Quiet title", label: "Quiet title" },
  { value: "Lower third", label: "Lower third" },
  { value: "Chapter", label: "Chapter" },
];

type MentionsHandle = {
  list: (node: React.ReactNode) => React.ReactNode;
  button: React.ReactNode;
  fieldProps: Record<string, unknown>;
  handleKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  handleChange: (e: React.ChangeEvent<HTMLTextAreaElement>) => void;
};

type Props = {
  empty?: boolean;
  wholeScreen?: boolean;
  hosted?: boolean;
  tab: RightTab;
  onTab: (tab: RightTab) => void;
  tool: ActiveTool;
  onTool: (tool: ActiveTool) => void;
  waitingCount: number;
  notes: Note[];
  selectedNoteId: number | null;
  currentNote?: Note;
  previousNote?: Note;
  draftNote: Note;
  body: string;
  onBody: (text: string) => void;
  range: Span;
  total: number;
  frame: number;
  revision: number;
  project: Project;
  layerStack?: LayerStack;
  selectedLayerId?: string | null;
  selectedSoundClip?: SoundClip;
  onClearSoundClip?: () => void;
  onChangeSoundClipVolume?: (clipId: string, volume: number) => void;
  onChangeSoundClipFades?: (clipId: string, delta: { fadeIn?: number; fadeOut?: number }) => void;
  onSplitSoundClip?: (clipId: string, splitFrame: number) => void;
  onRemoveSoundClip?: (clipId: string) => void;
  onRenameLayer?: (layerId: string, name: string) => void;
  onChangeLayers?: (next: LayerStack) => void;
  playing?: boolean;
  readMixerMeters?: () => MixerMetersSnapshot | null;
  stems?: Stems;
  sequence: Sequence;
  sourceUrl: string;
  effects: Effects;
  onAdjust: (effects: Effects, group: Effects["groups"][number]) => void;
  onSeekRelative: (relFrame: number) => void;
  onOpenNote: (note: Note) => void;
  onEditInstruction: () => void;
  onWholeFilmRange: () => void;
  onReframe: () => void;
  onCutSequence: (seq: Sequence) => void;
  onApplyCaptions: (lines: Array<Span & { text: string }>) => void;
  onDetectBeats: () => Promise<number>;
  comparing: boolean;
  audition: "proposed" | "before";
  onAudition: (mode: "proposed" | "before") => void;
  speechModel: string;
  speechModels?: SpeechModelOption[];
  onSpeechModel: (model: string) => void;
  transcribe?: VideoStorage["transcribe"];
  plugins?: PluginInteropAPI;
  activePlugins?: PluginInteropAPI;
  editors: readonly EditorAgent[];
  accessDenied: boolean;
  onAccessDenied: (denied: boolean) => void;
  skills: VideoSkill[];
  selectedSkill: string;
  onSkill: (skill: string) => void;
  selectedAgentId: string;
  selectedAgentName: string;
  onAgent: (id: string, name: string) => void;
  onSaveNote: (note: Note) => void;
  onSettleNote: (id: number, delivery: NonNullable<Note["delivery"]>) => void;
  onFlush: () => Promise<void>;
  onPreviewHandoff: (note: Note) => void;
  mentions: MentionsHandle;
  rangeFieldRef: React.RefObject<HTMLTextAreaElement>;
  onStartResize: (startX: number, target: HTMLElement, pointerId: number) => void;
};

export function RightRail(props: Props) {
  const {
    empty = false,
    wholeScreen = false,
    hosted = false,
    tab,
    onTab,
    tool,
    onTool,
    waitingCount,
    notes,
    selectedNoteId,
    currentNote,
    previousNote,
    draftNote,
    body,
    onBody,
    range,
    total,
    frame,
    revision,
    project,
    layerStack,
    selectedLayerId,
    selectedSoundClip,
    onClearSoundClip,
    onChangeSoundClipVolume,
    onChangeSoundClipFades,
    onSplitSoundClip,
    onRemoveSoundClip,
    onRenameLayer,
    onChangeLayers,
    playing,
    readMixerMeters,
    sequence,
    sourceUrl,
    effects: e,
    onAdjust,
    onSeekRelative,
    onOpenNote,
    onEditInstruction,
    onWholeFilmRange,
    onReframe,
    onCutSequence,
    onApplyCaptions,
    comparing,
    audition,
    onAudition,
    speechModel,
    speechModels,
    onSpeechModel,
    transcribe,
    plugins,
    activePlugins,
    editors,
    accessDenied,
    onAccessDenied,
    skills,
    selectedSkill,
    onSkill,
    selectedAgentId,
    selectedAgentName,
    onAgent,
    onSaveNote,
    onSettleNote,
    onFlush,
    onPreviewHandoff,
    mentions,
    rangeFieldRef,
    onStartResize,
  } = props;

  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [tab, selectedNoteId, tool]);

  const activeLayer = layerStack?.layers.find((l) => l.id === selectedLayerId);
  const activeExtraTextLayer =
    activeLayer && activeLayer.kind === "text" && !activeLayer.base ? activeLayer : undefined;
  const activeExtraTextClip = activeExtraTextLayer
    ? layerStack?.textClips.find(
        (c) => c.layerId === activeExtraTextLayer.id && c.start === range.start && c.end === range.end,
      )
    : undefined;
  const soundLayers = layerStack ? splitLayerGroups(layerStack).soundLayers : [];
  const activeSoundLayer = activeLayer && activeLayer.kind === "sound" ? activeLayer : undefined;
  const selectedNonSoundName = activeLayer && activeLayer.kind !== "sound" ? activeLayer.name : undefined;

  const duration = Math.max(1, range.end - range.start);
  const relFrame = Math.min(duration - 1, Math.max(0, frame - range.start));
  const width = project.media?.width ?? 480;
  const height = project.media?.height ?? 270;
  const isWholeFilm = range.start <= 0 && range.end >= total;
  const captionEnd = e.captionEnd ?? duration;

  const patchEffect = (delta: Partial<Effects>, group: Effects["groups"][number]) =>
    onAdjust({ ...e, ...delta }, group);

  const renderSlider = (
    label: string,
    value: number,
    min: number,
    max: number,
    unit: string,
    onChange: (n: number) => void,
    keyButton?: React.ReactNode,
  ) => {
    const pct = ((value - min) / Math.max(1, max - min)) * 100;
    return (
      <label className="lv-sl">
        <span>{label}</span>
        <output>
          {Math.round(value)}
          {unit}
        </output>
        {keyButton ?? <i aria-hidden="true" />}
        <input
          type="range"
          aria-label={label}
          min={min}
          max={max}
          value={value}
          style={{ "--lv-v": `${pct}%` } as React.CSSProperties}
          onChange={(ev) => onChange(Number(ev.target.value))}
        />
      </label>
    );
  };

  const renderAnimated = (
    key: Key,
    label: string,
    group: Effects["groups"][number],
    min = 0,
    max = 100,
    unit = "%",
  ) => {
    const points = e.keys[key] ?? [];
    const currentVal = valueAt(e, key, relFrame);
    const exists = points.some((p) => p.frame === relFrame);
    return renderSlider(
      label,
      currentVal,
      min,
      max,
      unit,
      (v) =>
        points.length
          ? onAdjust(keyAt(e, key, relFrame, v), group)
          : patchEffect({ values: { ...e.values, [key]: v } }, group),
      <button
        type="button"
        className="lv-kf"
        aria-label={`${exists ? "Remove" : "Add"} ${label} keyframe`}
        aria-pressed={exists}
        title="Remember this value here"
        onClick={() => onAdjust(keyAt(e, key, relFrame, exists ? undefined : currentVal), group)}
      >
        <i aria-hidden="true" />
      </button>,
    );
  };

  const atPosition =
    e.keys.x?.some((p) => p.frame === relFrame) || e.keys.y?.some((p) => p.frame === relFrame);
  const keyTimes = [
    ...new Set(Object.values(e.keys).flatMap((points) => points?.map((p) => p.frame) ?? [])),
  ].sort((a, b) => a - b);

  const fadeVal = Math.max(1, Math.min(8, Math.floor(duration / 2)));
  const activeTransition =
    e.transition === -1 ? "dissolve" : e.transition === -2 ? "slide" : e.transition > 0 ? "fade" : "cut";

  const sortedNotes = [...notes].sort((a, b) => REVIEW_ORDER[a.status] - REVIEW_ORDER[b.status]);

  const renderSection = (activeTab: RightTab) => (
    <>
        {empty ? (
          activeTab === "changes" ? (
            <div className="lv-rail-empty">
              <p>Say what should change, an agent does it.</p>
            </div>
          ) : activeTab === "look" ? (
            <div className="lv-rail-empty">
              <p>Choose a film to adjust its look.</p>
            </div>
          ) : activeTab === "text" ? (
            <div className="lv-rail-empty">
              <p>Choose a film to write titles or captions.</p>
            </div>
          ) : (
            <div className="lv-rail-empty">
              <p>Choose a film to mix its sound.</p>
            </div>
          )
        ) : (
          <>
        {activeTab === "changes" && (
          <>
            {tool === "Cut silences" ? (
              <AudioTools
                key={`cut:${revision}:${range.start}:${range.end}`}
                tool="Cut silences"
                speechModel={speechModel}
                speechModels={speechModels}
                onSpeechModel={onSpeechModel}
                transcribe={transcribe}
                url={sourceUrl}
                range={range}
                sequence={sequence}
                onClose={() => onTool(undefined)}
                onCut={(next) => {
                  onTool(undefined);
                  onCutSequence(next);
                }}
                onCaptions={onApplyCaptions}
              />
            ) : (
              <>
                <div className="lv-changes-head">
                  <h3>Changes · {notes.length}</h3>
                  {currentNote?.anchor && currentNote.status === "Open" && !previousNote && (
                    <button type="button" className="lv-link-btn" onClick={onEditInstruction}>
                      Edit instruction
                    </button>
                  )}
                </div>

                {currentNote?.replies?.map((r, i) => (
                  <p className="lv-hint" key={i}>
                    {r}
                  </p>
                ))}

                {currentNote?.delivery && currentNote.status !== "Done" && (
                  <p className="lv-delivery-status" role="status">
                    {currentNote.delivery.state === "unknown"
                      ? "Delivery unconfirmed · check before resending"
                      : currentNote.delivery.state === "sending"
                        ? "Sending…"
                        : currentNote.status === "Ready"
                          ? "Proposal ready"
                          : `Queued for ${currentNote.delivery.agentName || selectedAgentName}`}
                  </p>
                )}

                {currentNote?.anchor &&
                  currentNote.status !== "Done" &&
                  currentNote.delivery?.state !== "sending" && (
                    <Handoff
                      memory={project}
                      key={currentNote.id}
                      plugins={plugins}
                      note={currentNote}
                      revision={revision}
                      project={project.id}
                      skill={selectedSkill}
                      preview={onPreviewHandoff}
                    />
                  )}

                <div className="lv-ch-list">
                  {sortedNotes.map((note) => {
                    const who = note.delivery?.agentName ?? note.agentName ?? selectedAgentName;
                    const isWaiting = note.status === "Ready";
                    const isWorking = note.status === "Editing";
                    const isDone = note.status === "Done";
                    return (
                      <button
                        key={note.id}
                        type="button"
                        className="lv-ch"
                        aria-current={note.id === selectedNoteId || undefined}
                        onClick={() => onOpenNote(note)}
                      >
                        <header>
                          <AgentFace name={who} seed={note.delivery?.agentId || who} />
                          <b>{who}</b>
                          <span className="lv-g" />
                          <time>{stamp(note)}</time>
                        </header>
                        <p>{note.body}</p>
                        <footer className={isWaiting ? "is-wait" : undefined} data-state={note.status}>
                          {isDone ? (
                            <>
                              <Check size={13} aria-hidden="true" /> In the film
                            </>
                          ) : isWaiting ? (
                            <>
                              <i className="lv-dot" aria-hidden="true" /> Ready, have a look
                            </>
                          ) : isWorking ? (
                            <>
                              <i className="lv-dot is-dim" aria-hidden="true" /> {who} is working on it
                            </>
                          ) : (
                            <>Open</>
                          )}
                        </footer>
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </>
        )}

        {activeTab === "look" && (
          <div className="lv-settings-pane">
            <h4>Shape of the film</h4>
            <div className="lv-seg" role="group" aria-label="Shape of the film">
              {SHAPES.map((s) => (
                <button
                  key={s.crop}
                  type="button"
                  aria-pressed={e.crop === s.crop}
                  onClick={() => patchEffect({ crop: s.crop, follow: false }, "Picture")}
                >
                  <i className="lv-shape" style={{ width: `${s.w}px`, height: `${s.h}px` }} aria-hidden="true" />
                  {s.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="lv-sw"
              role="switch"
              aria-checked={!!e.follow}
              onClick={onReframe}
            >
              <span>Follow subject (9:16)</span>
              <i aria-hidden="true" />
            </button>

            <h4>Light and colour</h4>
            <div className="lv-seg" role="group" aria-label="Filter">
              {(["Original", "Warm", "Monochrome"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  aria-pressed={e.filter === f}
                  onClick={() => patchEffect({ filter: f }, "Picture")}
                >
                  {f}
                </button>
              ))}
            </div>
            {renderSlider("Brightness", e.brightness, 0, 200, "%", (v) => patchEffect({ brightness: v }, "Picture"))}
            {renderSlider("Contrast", e.contrast, 0, 200, "%", (v) => patchEffect({ contrast: v }, "Picture"))}
            {renderSlider("Saturation", e.saturation, 0, 200, "%", (v) => patchEffect({ saturation: v }, "Picture"))}

            <h4>Size and place</h4>
            {renderAnimated("scale", "Scale", "Picture", 25, 250)}
            {renderAnimated("opacity", "Opacity", "Picture", 0, 100)}
            {keyTimes.length > 0 && (
              <div className="lv-keyline" aria-label="Keyframes">
                <time>{shortClock(range.start)}</time>
                <div>
                  {keyTimes.map((f, i) => (
                    <button
                      key={f}
                      type="button"
                      aria-label={timecode(range.start + f)}
                      style={{ left: `${(100 * f) / duration}%` }}
                      onClick={() => onSeekRelative(f)}
                    >
                      {i > 0 && i < keyTimes.length - 1 ? "◇" : "◆"}
                    </button>
                  ))}
                </div>
                <time>{shortClock(range.end)}</time>
              </div>
            )}

            <h4>Speed</h4>
            <div className="lv-seg" role="group" aria-label="Speed">
              {SPEEDS.map((s) => (
                <button
                  key={s.value}
                  type="button"
                  aria-pressed={e.speed === s.value}
                  onClick={() => patchEffect({ speed: s.value }, "Picture")}
                >
                  {s.label}
                </button>
              ))}
            </div>

            <h4>How it begins</h4>
            <div className="lv-seg" role="group" aria-label="Transition">
              <button
                type="button"
                aria-pressed={activeTransition === "cut"}
                onClick={() => patchEffect({ transition: 0 }, "Picture")}
              >
                Cut
              </button>
              <button
                type="button"
                disabled={duration < 2}
                aria-pressed={activeTransition === "fade"}
                onClick={() => patchEffect({ transition: fadeVal }, "Picture")}
              >
                Fade
              </button>
              <button
                type="button"
                aria-pressed={activeTransition === "dissolve"}
                onClick={() => patchEffect({ transition: -1 }, "Picture")}
              >
                Blend
              </button>
              <button
                type="button"
                aria-pressed={activeTransition === "slide"}
                onClick={() => patchEffect({ transition: -2 }, "Picture")}
              >
                Slide
              </button>
            </div>
          </div>
        )}

        {activeTab === "text" && (
          <div className="lv-settings-pane">
            {tool === "Auto captions" ? (
              <AudioTools
                key={`cap:${revision}:${range.start}:${range.end}`}
                tool="Auto captions"
                speechModel={speechModel}
                speechModels={speechModels}
                onSpeechModel={onSpeechModel}
                transcribe={transcribe}
                url={sourceUrl}
                range={range}
                sequence={sequence}
                onClose={() => onTool(undefined)}
                onCut={onCutSequence}
                onCaptions={onApplyCaptions}
              />
            ) : (
              <>
                <h4>{activeExtraTextLayer ? `Words on ${activeExtraTextLayer.name}` : "Words on the picture"}</h4>
                <p className="lv-hint">
                  {shortClock(range.start + (activeExtraTextLayer ? 0 : e.captionStart))} to{" "}
                  {shortClock(range.start + (activeExtraTextLayer ? duration : captionEnd))}
                </p>
                <Textarea bare
                  className="lv-write"
                  rows={3}
                  aria-label={activeExtraTextLayer ? `${activeExtraTextLayer.name} text` : "Caption text"}
                  maxLength={100}
                  placeholder="Write words for this part"
                  value={activeExtraTextLayer ? (activeExtraTextClip?.text ?? "") : e.caption}
                  onChange={(ev) => {
                    if (activeExtraTextLayer && layerStack && onChangeLayers) {
                      onChangeLayers(
                        upsertTextLayerClip(layerStack, {
                          layerId: activeExtraTextLayer.id,
                          text: ev.target.value,
                          start: range.start,
                          end: range.end,
                          style: activeExtraTextClip?.style ?? "Quiet title",
                        }),
                      );
                    } else {
                      patchEffect({ caption: ev.target.value }, "Captions");
                    }
                  }}
                />

                <h4>Where they stand</h4>
                <div className="lv-seg" role="group" aria-label="Title preset">
                  {TITLE_PRESETS.map((p) => (
                    <button
                      key={p.value}
                      type="button"
                      aria-pressed={e.preset === p.value}
                      onClick={() => patchEffect({ preset: p.value }, "Captions")}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                <h4>Position</h4>
                <div className="lv-position">
                  {(["x", "y"] as const).map((axis) => {
                    const size = axis === "x" ? width : height;
                    return (
                      <label key={axis}>
                        <span>{axis.toUpperCase()}</span>
                        <input
                          type="number"
                          aria-label={`Position ${axis.toUpperCase()}`}
                          min={-size / 2}
                          max={1.5 * size}
                          value={Math.round((0.5 + valueAt(e, axis, relFrame) / 100) * size)}
                          onChange={(ev) => {
                            const val = Math.max(-100, Math.min(100, (Number(ev.target.value) / size - 0.5) * 100));
                            if (e.keys[axis]?.length) onAdjust(keyAt(e, axis, relFrame, val), "Picture");
                            else patchEffect({ values: { ...e.values, [axis]: val } }, "Picture");
                          }}
                        />
                      </label>
                    );
                  })}
                  <button
                    type="button"
                    className="lv-kf"
                    aria-pressed={!!atPosition}
                    aria-label="Position keyframe"
                    title="Remember this position here"
                    onClick={() =>
                      onAdjust(
                        keyAt(
                          keyAt(e, "x", relFrame, atPosition ? undefined : valueAt(e, "x", relFrame)),
                          "y",
                          relFrame,
                          atPosition ? undefined : valueAt(e, "y", relFrame),
                        ),
                        "Picture",
                      )
                    }
                  >
                    <i aria-hidden="true" />
                  </button>
                </div>

                <h4>Captions</h4>
                <div className="lv-seg" role="group" aria-label="Caption mode">
                  {CAPTION_MODES.map((m) => (
                    <button
                      key={m.value}
                      type="button"
                      aria-pressed={e.captionMode === m.value}
                      onClick={() => patchEffect({ captionMode: m.value }, "Captions")}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  className="lv-key lv-pop-full lv-mt"
                  onClick={() => onTool("Auto captions")}
                >
                  Write captions from the voice
                </button>
              </>
            )}
          </div>
        )}

        {activeTab === "mix" && (
          <div className="lv-settings-pane">
            <ChannelMixer
              layer={activeSoundLayer}
              selectedNonSoundLayerName={selectedNonSoundName}
              channel={activeSoundLayer ? resolveSoundChannel(activeSoundLayer) : undefined}
              selectedSoundClip={selectedSoundClip}
              frame={frame}
              playing={playing}
              readMeters={readMixerMeters}
              duck={Boolean(e.duck)}
              onToggleDuck={() => patchEffect({ duck: !e.duck }, "Sound")}
              onToggleMute={
                layerStack && onChangeLayers
                  ? (layerId) => onChangeLayers(toggleLayerMuted(layerStack, layerId))
                  : undefined
              }
              onToggleSolo={
                layerStack && onChangeLayers
                  ? (layerId) => onChangeLayers(toggleLayerSolo(layerStack, layerId))
                  : undefined
              }
              onRenameLayer={onRenameLayer}
              onChangeChannel={
                layerStack && onChangeLayers
                  ? (layerId, updater) => onChangeLayers(updateSoundChannel(layerStack, layerId, updater))
                  : undefined
              }
              onClearSoundClip={onClearSoundClip}
              onChangeSoundClipVolume={onChangeSoundClipVolume}
              onChangeSoundClipFades={onChangeSoundClipFades}
              onSplitSoundClip={onSplitSoundClip}
              onRemoveSoundClip={onRemoveSoundClip}
            />

            {comparing && (
              <>
                <h4>Audition compare audio</h4>
                <div className="lv-seg" role="group" aria-label="Monitor audio">
                  <button
                    type="button"
                    aria-pressed={audition === "proposed"}
                    onClick={() => onAudition("proposed")}
                  >
                    Proposed
                  </button>
                  <button
                    type="button"
                    aria-pressed={audition === "before"}
                    onClick={() => onAudition("before")}
                  >
                    Before
                  </button>
                </div>
              </>
            )}
          </div>
        )}
          </>
        )}
    </>
  );

  const renderComposer = (show: boolean) => (
      <div className="lv-say" hidden={!show}>
        {!empty && !tool && (
          <div className="lv-sug">
            <button
              type="button"
              onClick={() => {
                onTab("text");
                onTool("Auto captions");
              }}
            >
              Captions
            </button>
            <button type="button" onClick={() => onTool("Cut silences")}>
              Cut the pauses
            </button>
            <button type="button" onClick={onReframe}>
              Upright
            </button>
          </div>
        )}

        <div className="lv-box" data-waiting={empty ? "true" : undefined}>
          {!empty && (
            <span className="lv-chip">
              {isWholeFilm ? "The whole film" : stamp(range)}
              {!isWholeFilm && (
                <button
                  type="button"
                  aria-label="Ask about the whole film"
                  title="Ask about the whole film"
                  onClick={onWholeFilmRange}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </span>
          )}
          {empty ? (
            <Textarea bare
              aria-label="Range comment"
              rows={2}
              disabled
              placeholder="What should change here?"
              value=""
              readOnly
            />
          ) : (
            <>
              {mentions.list(
                <Textarea bare
                  ref={rangeFieldRef}
                  aria-label="Range comment"
                  rows={2}
                  maxLength={2000}
                  placeholder="What should change here?"
                  value={body}
                  {...mentions.fieldProps}
                  onKeyDown={(ev) => mentions.handleKeyDown(ev)}
                  onChange={(ev) => {
                    onBody(ev.target.value);
                    mentions.handleChange(ev);
                  }}
                />,
              )}
              <Send
                memory={project}
                plugins={activePlugins}
                editors={editors}
                accessDenied={accessDenied}
                onAccessDenied={onAccessDenied}
                skills={skills}
                selectedSkill={selectedSkill}
                onSkill={onSkill}
                selectedAgentId={selectedAgentId}
                onAgent={onAgent}
                note={draftNote}
                revision={revision}
                project={project.id}
                save={onSaveNote}
                settle={onSettleNote}
                flush={onFlush}
                mentionButton={mentions.button}
              />
            </>
          )}
        </div>
      </div>
  );

  const renderMasterDial = (show: boolean) => {
    if (!show || empty || !layerStack || !onChangeLayers) return null;
    return (
      <WholeFilmDial
        masterDb={layerStack.masterDb ?? 0}
        soundLayerCount={soundLayers.length}
        playing={playing}
        readMeters={readMixerMeters}
        onChangeMasterDb={(db) => onChangeLayers(setMasterDb(layerStack, db))}
      />
    );
  };

  return (
    <>
      {wholeScreen &&
        RIGHT_TABS.map((item, order) => (
          <WholeScreenRightTab
            key={item.id}
            id={item.id}
            label={item.label}
            badge={item.id === "changes" && waitingCount > 0 ? waitingCount : undefined}
            defaultOpen={item.id === "changes"}
            order={order}
          >
            <div className="lv-editor lv-ws-panel" data-ws-rail-panel={item.id}>
              <div className="lv-scroll">{renderSection(item.id)}</div>
              {item.id === "mix" && renderMasterDial(true)}
              {item.id === "changes" && renderComposer(true)}
            </div>
          </WholeScreenRightTab>
        ))}

      {!hosted && (
        <aside className="lv-right" aria-label="Changes and settings">
          <i
            className="lv-grip lv-grip-r"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize right rail"
            onPointerDown={(ev) => {
              if (ev.button === 0) onStartResize(ev.clientX, ev.currentTarget, ev.pointerId);
            }}
          />

          <div className="lv-tabs-drawer" role="tablist" aria-label="Right rail sections">
            {RIGHT_TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => onTab(item.id)}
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

          <div ref={scrollRef} className="lv-scroll">
            {renderSection(tab)}
          </div>

          {renderMasterDial(tab === "mix")}
          {renderComposer(tab === "changes")}
        </aside>
      )}
    </>
  );
}
