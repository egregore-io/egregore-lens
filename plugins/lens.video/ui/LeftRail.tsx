import { useEffect, useRef, useState } from "react";
import { BookOpen, Check, Clapperboard, Film, Music } from "lucide-react";
import { WholeScreenLeftTab } from "@lens/plugin";
import sampleSource from "../assets/context.webm?inline";
import { Artwork, scenes as sampleScenes } from "./Artwork";
import type { Cut } from "./composition";
import { FPS, shortClock } from "./cut";
import { ImportMedia, type Media } from "./media";
import type { Project } from "./Project";
import { indexOfSource, sourceFrame, type Sequence } from "./sequence";
import { AudioBin } from "./Stems";
import {
  setSoundLayerLevel,
  setSoundLayerMedia,
  splitLayerGroups,
  toggleLayerMuted,
  type LayerStack,
} from "./layers";
import { SceneCover } from "./Storyboard";
import type { VideoStorage } from "./storage";
import type { LeftTab } from "./useEditorLayout";

export const CLIP_DRAG_MIME = "application/x-lens-video-clip";

export type DraggedClipPayload = {
  name: string;
  sourceStart: number;
  duration: number;
  mediaId?: string;
};

const LABELS = ["Intro", "Memory", "Layers", "Branch", "Outro"];
const SCENE_TITLES = ["Title", "Structure", "Capabilities", "Branching", "Outro"];
const stamp = (f: number) => shortClock(f);

export const LEFT_TABS: ReadonlyArray<{ id: LeftTab; label: string }> = [
  { id: "clips", label: "Clips" },
  { id: "sound", label: "Sound" },
  { id: "refs", label: "Lookbook" },
  { id: "plan", label: "Storyboard" },
];

const LEFT_TAB_ICONS: Readonly<Record<LeftTab, typeof Film>> = {
  clips: Film,
  sound: Music,
  refs: BookOpen,
  plan: Clapperboard,
};

function ImportedClipGrid({
  url,
  media,
  duration,
  sequence,
  frame,
  onSelectRange,
}: {
  url?: string;
  media: Media;
  duration: number;
  sequence: Sequence;
  frame: number;
  onSelectRange: (start: number, end: number) => void;
}) {
  const stripRef = useRef<HTMLDivElement>(null);
  const count = Math.min(5, Math.max(1, Math.ceil(duration / (FPS * 5))));
  const startOf = (i: number) => Math.floor((i * duration) / count);
  const endOf = (i: number) => (i === count - 1 ? duration : Math.floor(((i + 1) * duration) / count));

  useEffect(() => {
    if (!url || !stripRef.current) return;
    const canvases = stripRef.current.querySelectorAll("canvas");
    const decoder = document.createElement("video");
    decoder.muted = true;
    decoder.playsInline = true;
    let idx = 0;
    const seek = () => {
      decoder.currentTime = sourceFrame(sequence, Math.floor(((idx + 0.5) * duration) / count)) / FPS;
    };
    decoder.onloadedmetadata = seek;
    decoder.onseeked = () => {
      canvases[idx]?.getContext("2d")?.drawImage(decoder, 0, 0, 160, 90);
      if (++idx < count) seek();
      else decoder.removeAttribute("src");
    };
    decoder.src = url;
    return () => {
      decoder.onloadedmetadata = null;
      decoder.onseeked = null;
      decoder.removeAttribute("src");
      decoder.load();
    };
  }, [sequence, url, duration, count]);

  return (
    <div ref={stripRef} className="lv-clips-grid">
      {Array.from({ length: count }, (_, i) => {
        const a = startOf(i);
        const b = endOf(i);
        const active = frame >= a && frame < b;
        return (
          <button
            key={i}
            type="button"
            className="lv-clip-card"
            draggable
            onDragStart={(e) => {
              const payload: DraggedClipPayload = {
                name: count > 1 ? `${media.name} ${i + 1}` : media.name,
                sourceStart: sourceFrame(sequence, a),
                duration: Math.max(1, b - a),
                mediaId: media.id,
              };
              e.dataTransfer.setData(CLIP_DRAG_MIME, JSON.stringify(payload));
              e.dataTransfer.effectAllowed = "copy";
            }}
            aria-current={active || undefined}
            onClick={() => onSelectRange(a, b)}
          >
            <canvas width={160} height={90} aria-hidden="true" />
            <span>
              <b>{media.name}</b>
              <small>{stamp(b - a)}</small>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function SampleClipThumb({
  url,
  sourceStart,
  sourceEnd,
}: {
  url: string;
  sourceStart: number;
  sourceEnd: number;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const el = canvasRef.current;
    if (!url || !el) return;
    let active = true;
    const decoder = document.createElement("video");
    decoder.muted = true;
    decoder.playsInline = true;
    const midSec = (sourceStart + (sourceEnd - sourceStart) * 0.5) / FPS;
    decoder.onloadedmetadata = () => {
      decoder.currentTime = Math.max(0, midSec);
    };
    decoder.onseeked = () => {
      if (!active) return;
      const ctx = el.getContext("2d");
      if (ctx) {
        ctx.drawImage(decoder, 0, 0, el.width, el.height);
        setReady(true);
      }
      decoder.removeAttribute("src");
    };
    decoder.src = url;
    return () => {
      active = false;
      decoder.onloadedmetadata = null;
      decoder.onseeked = null;
      decoder.removeAttribute("src");
      if (decoder.readyState > 0) decoder.load();
    };
  }, [url, sourceStart, sourceEnd]);

  return (
    <div className="lv-clip-frame">
      {!ready && <Artwork source={sourceStart} />}
      <canvas
        ref={canvasRef}
        width={216}
        height={122}
        className={ready ? "is-ready" : undefined}
        aria-hidden="true"
      />
    </div>
  );
}

type Props = {
  wholeScreen?: boolean;
  hosted?: boolean;
  tab: LeftTab;
  onTab: (tab: LeftTab) => void;
  store?: VideoStorage;
  sourceUrl?: string;
  project?: Project;
  layerStack?: LayerStack;
  onChangeLayers?: (next: LayerStack) => void;
  cut?: Cut;
  duration: number;
  frame: number;
  onAddMedia: (media: Media) => void;
  onNewFilm: () => void;
  onChangeProject?: (project: Project) => void;
  onSelectRange: (start: number, end: number) => void;
  onStartResize: (startX: number, target: HTMLElement, pointerId: number) => void;
};

export function LeftRail({
  wholeScreen = false,
  hosted = false,
  tab,
  onTab,
  store,
  sourceUrl,
  project,
  layerStack,
  onChangeLayers,
  cut,
  duration,
  frame,
  onAddMedia,
  onNewFilm,
  onChangeProject,
  onSelectRange,
  onStartResize,
}: Props) {
  const sequence = cut?.sequence;
  const hasRealClips = Boolean(project && sequence && sequence.clips.length > 0);
  const isLegacySampleFilm = Boolean(project && !project.media && hasRealClips);
  const soundLayers = layerStack ? splitLayerGroups(layerStack).soundLayers : undefined;

  const sceneCount = project?.media ? Math.max(project.storyboard.length, 1) : 0;
  const sceneRows: ReadonlyArray<{ start: number; end: number }> = project?.media
    ? Array.from({ length: sceneCount }, (_, i) => ({
        start: Math.floor((project.media!.frames * i) / sceneCount),
        end: i === sceneCount - 1 ? project.media!.frames : Math.floor((project.media!.frames * (i + 1)) / sceneCount),
      }))
    : isLegacySampleFilm
      ? sampleScenes
      : [];

  const revise = (delta: Partial<Project>) => {
    if (!project || !onChangeProject) return;
    onChangeProject({ ...project, ...delta, approved: false });
  };

  const renderSection = (activeTab: LeftTab) => (
    <>
        {activeTab === "clips" && (
          <div className="lv-clips-wrap">
            {project?.media && sequence ? (
              <>
                <ImportedClipGrid
                  url={sourceUrl}
                  media={project.media}
                  duration={duration}
                  sequence={sequence}
                  frame={frame}
                  onSelectRange={onSelectRange}
                />
                <div className="lv-clip-add lv-mt">
                  <ImportMedia store={store} add={onAddMedia} variant="tile" label="Add a clip" />
                </div>
              </>
            ) : isLegacySampleFilm && sequence ? (
              <div className="lv-clips-grid">
                {sampleScenes.map(({ start, end }, i) => {
                  const mappedStart = indexOfSource(sequence, start);
                  const mappedEnd = indexOfSource(sequence, Math.max(start, end - 1)) + 1;
                  const disabled = mappedStart < 0;
                  const active = !disabled && frame >= mappedStart && frame < Math.max(mappedStart + 1, mappedEnd);
                  return (
                    <button
                      key={start}
                      type="button"
                      className="lv-clip-card"
                      disabled={disabled}
                      draggable={!disabled}
                      onDragStart={(e) => {
                        const payload: DraggedClipPayload = {
                          name: LABELS[i] ?? `Clip ${i + 1}`,
                          sourceStart: start,
                          duration: Math.max(1, end - start),
                        };
                        e.dataTransfer.setData(CLIP_DRAG_MIME, JSON.stringify(payload));
                        e.dataTransfer.effectAllowed = "copy";
                      }}
                      aria-current={active || undefined}
                      onClick={() => {
                        if (!disabled) onSelectRange(mappedStart, Math.max(mappedStart + 1, mappedEnd));
                      }}
                    >
                      <SampleClipThumb
                        url={sourceUrl ?? sampleSource}
                        sourceStart={start}
                        sourceEnd={end}
                      />
                      <span>
                        <b>{LABELS[i]}</b>
                        <small>{stamp(end - start)}</small>
                      </span>
                    </button>
                  );
                })}
                <div className="lv-clip-add">
                  <ImportMedia store={store} add={onAddMedia} variant="tile" label="Add a clip" />
                </div>
              </div>
            ) : (
              <div className="lv-clips-grid">
                <div className="lv-clip-add">
                  <ImportMedia store={store} add={onAddMedia} variant="tile" label="Add a clip" />
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === "sound" && (
          project && onChangeProject ? (
            <div className="lv-sound-bin">
              <p className="lv-hint">Audio tracks loaded into this film. Import sound into any layer.</p>
              <AudioBin
                store={store}
                stems={project.stems}
                soundLayers={soundLayers}
                change={(stems) => onChangeProject({ ...project, stems })}
                onSetLayerMedia={
                  layerStack && onChangeLayers
                    ? (layerId, media) => onChangeLayers(setSoundLayerMedia(layerStack, layerId, media))
                    : undefined
                }
                onSetLayerLevel={
                  layerStack && onChangeLayers
                    ? (layerId, level) => onChangeLayers(setSoundLayerLevel(layerStack, layerId, level))
                    : undefined
                }
                onToggleLayerMute={
                  layerStack && onChangeLayers
                    ? (layerId) => onChangeLayers(toggleLayerMuted(layerStack, layerId))
                    : undefined
                }
              />
            </div>
          ) : (
            <div className="lv-rail-empty">
              <p>Sounds loaded into your film appear here.</p>
              <ImportMedia
                store={store}
                add={onAddMedia}
                variant="button"
                label="Choose a film"
                className="lv-key"
              />
            </div>
          )
        )}

        {activeTab === "refs" && (
          project && onChangeProject ? (
            <div className="lv-refs-panel">
              <p className="lv-hint">Visual direction for this film. Agents work towards it.</p>
              <div className="lv-direction-card">
                <h4>Direction</h4>
                <textarea
                  className="lv-write"
                  rows={4}
                  aria-label="Direction"
                  maxLength={1000}
                  placeholder="Describe light, colour, and pacing"
                  value={project.direction}
                  onChange={(e) => revise({ direction: e.target.value })}
                />
              </div>
            </div>
          ) : (
            <div className="lv-rail-empty">
              <p>Visual direction for your film lives here.</p>
              <button type="button" className="lv-key" onClick={onNewFilm}>
                New film
              </button>
            </div>
          )
        )}

        {activeTab === "plan" && (
          project && onChangeProject ? (
            <div className="lv-plan-panel">
              <h4>The story</h4>
              <textarea
                className="lv-write"
                rows={3}
                aria-label="Brief"
                maxLength={2000}
                placeholder="What this film explains"
                value={project.brief}
                onChange={(e) => revise({ brief: e.target.value })}
              />

              {sceneRows.length > 0 && (
                <>
                  <h4>Scenes</h4>
                  {sceneRows.map(({ start, end }, i) => {
                    const mappedStart = sequence ? indexOfSource(sequence, start) : -1;
                    const mappedEnd = sequence ? indexOfSource(sequence, Math.max(start, end - 1)) + 1 : -1;
                    const sceneLabel = SCENE_TITLES[i] ?? `Scene ${i + 1}`;
                    return (
                      <div className="lv-plan-scene" key={i}>
                        <header>
                          <b>
                            {i + 1}. {sceneLabel}
                          </b>
                          <small>{stamp(end - start)}</small>
                        </header>
                        <textarea
                          className="lv-write lv-plan-desc"
                          rows={2}
                          aria-label={sceneLabel}
                          maxLength={500}
                          placeholder="Scene description"
                          value={project.storyboard[i] ?? ""}
                          onChange={(e) =>
                            revise({
                              storyboard: sceneRows.map((_, j) =>
                                j === i ? e.target.value : (project.storyboard[j] ?? ""),
                              ),
                            })
                          }
                        />
                        {mappedStart >= 0 && (
                          <div className="lv-plan-thumbs">
                            <button
                              type="button"
                              className="lv-plan-thumb"
                              onClick={() => onSelectRange(mappedStart, Math.max(mappedStart + 1, mappedEnd))}
                            >
                              {isLegacySampleFilm ? <SceneCover index={i} /> : <span className="lv-scene-time">{stamp(mappedStart)}</span>}
                              <small>Key frame</small>
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              )}

              <div className="lv-plan-approve">
                <span className="lv-status" data-approved={project.approved}>
                  {project.approved ? "Approved" : "Awaiting approval"}
                </span>
                {project.approved ? (
                  <button
                    type="button"
                    className="lv-key lv-pop-full"
                    onClick={() => revise({})}
                  >
                    <Check size={14} aria-hidden="true" /> Approved · Request changes
                  </button>
                ) : (
                  <button
                    type="button"
                    className="lv-key lv-key-main lv-pop-full"
                    disabled={
                      !project.brief.trim() ||
                      !project.direction.trim() ||
                      (sceneRows.length > 0 && sceneRows.some((_, i) => !(project.storyboard[i] ?? "").trim()))
                    }
                    onClick={() => onChangeProject({ ...project, approved: true })}
                  >
                    <Check size={14} aria-hidden="true" /> Approve both
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="lv-rail-empty">
              <p>Plan the scenes of your film here.</p>
              <button type="button" className="lv-key" onClick={onNewFilm}>
                New film
              </button>
            </div>
          )
        )}
    </>
  );

  return (
    <>
      {wholeScreen &&
        LEFT_TABS.map((item, order) => (
          <WholeScreenLeftTab
            key={item.id}
            id={item.id}
            label={item.label}
            Icon={LEFT_TAB_ICONS[item.id]}
            order={order}
          >
            <div className="lv-editor lv-ws-panel" data-ws-rail-panel={item.id}>
              <div className="lv-scroll">{renderSection(item.id)}</div>
            </div>
          </WholeScreenLeftTab>
        ))}

      {!hosted && (
        <section className="lv-left" aria-label="Film materials">
          <div className="lv-tabs-drawer" role="tablist" aria-label="Left rail sections">
            {LEFT_TABS.map((item) => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                onClick={() => onTab(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <div className="lv-scroll">{renderSection(tab)}</div>

          <i
            className="lv-grip lv-grip-l"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize left rail"
            onPointerDown={(e) => {
              if (e.button === 0) onStartResize(e.clientX, e.currentTarget, e.pointerId);
            }}
          />
        </section>
      )}
    </>
  );
}
