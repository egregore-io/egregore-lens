import { useLayoutEffect, useRef, useState } from "react";
import { Maximize, Pause, Play, Repeat, SkipBack, SkipForward, Volume2, VolumeX } from "lucide-react";
import sampleSource from "../assets/context.webm?inline";
import { connectMix } from "./audio";
import { atFrame } from "./composition";
import { contains, FPS, picture, shortClock, timecode, type Note, type Span } from "./cut";
import { AgentFace } from "./EditorIcons";
import { cropInsetsPct } from "./effects";
import { createFramer } from "./framing";
import { Titles } from "./Monitor";
import {
  activePictureOverlaysAt,
  activeTextClipsAt,
  isBasePictureHidden,
  isBaseTextHidden,
  splitLayerGroups,
  type ActivePictureOverlay,
  type LayerStack,
} from "./layers";
import { indexOfSource, lengthOf, sourceFrame, type Sequence } from "./sequence";
import { stemMixer, useStemBuffers, type Stems } from "./Stems";
import { ImportMedia, useMedia, type Media } from "./media";
import type { MixerMetersSnapshot } from "./mixer";
import type { VideoStorage } from "./storage";

function PictureOverlayTile({
  item,
  store,
  fallbackUrl,
  frame,
  playing,
}: {
  item: ActivePictureOverlay;
  store?: VideoStorage;
  fallbackUrl: string;
  frame: number;
  playing: boolean;
}) {
  const overlayMedia = useMedia(store, item.clip.mediaId);
  const src = overlayMedia?.url ?? fallbackUrl;
  const ref = useRef<HTMLVideoElement>(null);
  const targetSec = Math.max(0, (item.clip.sourceStart + Math.max(0, frame - item.clip.start)) / FPS);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (Math.abs((el.currentTime || 0) - targetSec) > 0.12) {
      try {
        el.currentTime = targetSec;
      } catch {
        /* jsdom */
      }
    }
    if (playing && el.paused) {
      void el.play().catch(() => {});
    } else if (!playing && !el.paused) {
      el.pause();
    }
  }, [targetSec, playing, src]);

  return (
    <div
      className="lv-pip-layer"
      data-layer-id={item.layer.id}
      aria-label={`${item.layer.name}: ${item.clip.name}`}
      style={{
        left: `${(item.box.x * 100).toFixed(2)}%`,
        top: `${(item.box.y * 100).toFixed(2)}%`,
        width: `${(item.box.w * 100).toFixed(2)}%`,
        height: `${(item.box.h * 100).toFixed(2)}%`,
        zIndex: 4 + item.zIndex,
      }}
    >
      <video ref={ref} src={src} playsInline muted preload="auto" aria-hidden="true" />
      <span className="lv-pip-tag">{item.clip.name}</span>
    </div>
  );
}

type Props = {
  empty?: boolean;
  onAddMedia?: (media: Media) => void;
  onNewFilm?: () => void;
  store?: VideoStorage;
  stems?: Stems;
  layerStack?: LayerStack;
  media?: Media;
  url?: string;
  urlError?: string;
  sequence: Sequence;
  initialLoop: boolean;
  frame: number;
  range: Span;
  accepted: Note[];
  proposal?: Note;
  proposalAgentName: string;
  proposalOutdated: boolean;
  compareSplit: number;
  audition: "proposed" | "before";
  aspectRatio: string;
  onCompareSplit: (pct: number) => void;
  onAcceptProposal: () => void;
  onKeepBefore: () => void;
  onAskAgain: () => void;
  onFrame: (value: number) => void;
  seek: (value: number) => void;
  video: React.RefObject<HTMLVideoElement>;
  mixerMetersRef?: React.MutableRefObject<(() => MixerMetersSnapshot | null) | null>;
  onPlayingChange?: (playing: boolean) => void;
};

const shortTime = (f: number) => shortClock(f);
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

export function PictureStage({
  empty = false,
  onAddMedia,
  onNewFilm,
  store,
  stems,
  layerStack,
  media,
  url,
  urlError,
  sequence,
  initialLoop,
  frame,
  range,
  accepted,
  proposal,
  proposalAgentName,
  proposalOutdated,
  compareSplit,
  audition,
  aspectRatio,
  onCompareSplit,
  onAcceptProposal,
  onKeepBefore,
  onAskAgain,
  onFrame,
  seek,
  video,
  mixerMetersRef,
  onPlayingChange,
}: Props) {
  const soundLayers = layerStack ? splitLayerGroups(layerStack).soundLayers : undefined;
  const soundClips = layerStack?.soundClips;
  const { buffers, error: stemError } = useStemBuffers(store, stems, soundLayers, soundClips);
  const source = url ?? sampleSource;
  const basePictureHidden = layerStack ? isBasePictureHidden(layerStack) : false;
  const baseTextHidden = layerStack ? isBaseTextHidden(layerStack) : false;
  const activeOverlays = layerStack ? activePictureOverlaysAt(layerStack, frame) : [];
  const mirror = useRef<HTMLCanvasElement>(null);
  const processed = useRef<HTMLCanvasElement>(null);
  const framer = useRef<ReturnType<typeof createFramer>>();
  const filmRef = useRef<HTMLDivElement>(null);
  const outgoing = useRef<HTMLCanvasElement>(null);
  const snapshot = useRef<HTMLCanvasElement>();
  const sound = useRef<{
    context: AudioContext;
    lanes: ReturnType<typeof stemMixer>;
    apply: ReturnType<typeof connectMix>;
  }>();

  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(initialLoop);
  const [muted, setMuted] = useState(true);
  const [error, setError] = useState("");

  const total = lengthOf(sequence);
  const before = atFrame(accepted, frame, sequence);
  const after = proposal ? atFrame([...accepted, proposal], frame, sequence) : before;
  const heard = proposal && audition === "before" ? before : after;
  const processing = !!before.framing.follow;
  const bounded = loop || !!proposal;

  useLayoutEffect(
    () => () => {
      void sound.current?.context.close();
      sound.current = undefined;
    },
    [],
  );

  function enableAudio() {
    const el = video.current;
    if (!el) return;
    if (!sound.current && typeof AudioContext !== "undefined") {
      const context = new AudioContext();
      const lanes = stemMixer(context, context.destination);
      sound.current = {
        context,
        lanes,
        apply: connectMix(context, context.createMediaElementSource(el), lanes.master),
      };
    }
    sound.current?.lanes.setMasterDb(layerStack?.masterDb ?? 0);
    sound.current?.apply(heard);
    void sound.current?.context.resume();
  }

  useLayoutEffect(() => {
    onPlayingChange?.(playing);
  }, [playing, onPlayingChange]);

  useLayoutEffect(() => {
    if (!mixerMetersRef) return;
    mixerMetersRef.current = () => (playing && !muted ? (sound.current?.lanes.readMeters() ?? null) : null);
    return () => {
      mixerMetersRef.current = null;
    };
  }, [mixerMetersRef, playing, muted]);

  const srcFrame = sourceFrame(sequence, frame);
  useLayoutEffect(() => {
    if (!video.current) return;
    sound.current?.apply(heard);
    if (!muted && playing) {
      sound.current?.lanes.tick(
        stems,
        buffers,
        sourceFrame(sequence, frame) / FPS,
        heard.speed,
        heard.mix,
        soundLayers,
        soundClips,
        frame / FPS,
        layerStack?.masterDb ?? 0,
      );
    } else {
      sound.current?.lanes.setMasterDb(layerStack?.masterDb ?? 0);
      sound.current?.lanes.pause();
    }
    video.current.volume = heard.volume;
    video.current.playbackRate = heard.speed;
  }, [video, heard, muted, playing, stems, buffers, sequence, frame, soundLayers, soundClips, layerStack?.masterDb]);

  useLayoutEffect(() => {
    const el = video.current;
    if (!el) return;
    let raf = 0;
    const draw = () => {
      if (el.readyState < 2) return;
      if (before.dissolve > 0 && outgoing.current && snapshot.current) {
        outgoing.current.getContext("2d")?.drawImage(snapshot.current, 0, 0);
      } else if (!before.dissolve && accepted.some((n) => n.effects?.transition)) {
        const canvas = (snapshot.current ??= document.createElement("canvas"));
        if (canvas.width !== el.videoWidth || canvas.height !== el.videoHeight) {
          canvas.width = el.videoWidth;
          canvas.height = el.videoHeight;
        }
        canvas.getContext("2d")?.drawImage(el, 0, 0);
      }
      const paint = (target: HTMLCanvasElement | null, fx: typeof before) => {
        if (!target) return;
        const ctx = target.getContext("2d");
        if (!ctx) return;
        const src = fx.framing.follow ? (framer.current ??= createFramer())(el, fx.framing) : el;
        ctx.clearRect(0, 0, target.width, target.height);
        const w = target.width;
        const h = target.height;
        const width = fx.framing.follow ? Math.min(w, (h * 9) / 16) : w;
        const height = fx.framing.follow ? Math.min(h, (w * 16) / 9) : h;
        ctx.drawImage(src, (w - width) / 2, (h - height) / 2, width, height);
      };
      paint(processed.current, before);
      paint(mirror.current, after);
    };
    const tick = () => {
      if (!el.seeking) {
        const sourcePos = Math.floor(el.currentTime * FPS + 0.0001);
        let f = indexOfSource(sequence, sourcePos);
        if (f < 0) {
          const next = sequence.clips.find((c) => c.start > sourcePos);
          f = next ? indexOfSource(sequence, next.start) : total;
        }
        if (bounded && (f >= range.end || f < range.start)) f = range.start;
        if (f >= total) {
          el.pause();
          seek(0);
          return;
        }
        const target = sourceFrame(sequence, f);
        if (target !== sourcePos) {
          el.currentTime = target / FPS;
          onFrame(f);
        } else {
          onFrame(f);
          draw();
        }
      }
      raf = requestAnimationFrame(tick);
    };
    draw();
    el.addEventListener("seeked", draw);
    el.addEventListener("loadeddata", draw);
    if (playing) raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("seeked", draw);
      el.removeEventListener("loadeddata", draw);
    };
  }, [video, playing, bounded, range, onFrame, sequence, total, media, before, after, accepted, seek]);

  function togglePlay() {
    const el = video.current;
    if (!el) return;
    if (!el.paused) return el.pause();
    if (bounded && !contains(range, frame)) seek(range.start);
    setError("");
    if (!muted) enableAudio();
    void el.play().catch((err) => {
      if (err.name !== "AbortError") setError("Playback unavailable. Try again.");
    });
  }

  function startWipeDrag(e: React.PointerEvent<HTMLElement>) {
    if (e.button !== 0 || !filmRef.current) return;
    e.preventDefault();
    const box = filmRef.current.getBoundingClientRect();
    let latest = compareSplit;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* jsdom */
    }
    const update = (clientX: number) => {
      latest = clamp(((clientX - box.left) / Math.max(1, box.width)) * 100, 4, 96);
      filmRef.current?.style.setProperty("--lv-cut", `${latest}%`);
    };
    update(e.clientX);
    const onMove = (ev: PointerEvent) => update(ev.clientX);
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      onCompareSplit(latest);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  const resolvedAr = aspectRatio || (media ? `${media.width} / ${media.height}` : "16 / 9");
  const arParts = resolvedAr.split("/").map((v) => Number(v.trim()));
  const containerRatio =
    arParts.length === 2 && arParts[0] > 0 && arParts[1] > 0 ? arParts[0] / arParts[1] : 16 / 9;
  const layerStyleOf = (fx: typeof before): React.CSSProperties => {
    const { x, y } = cropInsetsPct(fx.crop, containerRatio, fx.framing.follow);
    return x > 0 || y > 0
      ? { ...fx.style, clipPath: `inset(${y.toFixed(4)}% ${x.toFixed(4)}%)` }
      : fx.style;
  };
  const beforeStyle = layerStyleOf(before);
  const afterStyle = layerStyleOf(after);

  if (empty) {
    return (
      <section className="lv-mid" aria-label="Picture">
        <div className="lv-stage">
          <div className="lv-film lv-screen lv-empty-plate" style={{ "--lv-ar": "16 / 9" } as React.CSSProperties}>
            <div className="lv-empty-stage">
              <p>No film yet</p>
              <div className="lv-empty-actions">
                {onAddMedia && (
                  <ImportMedia
                    store={store}
                    add={onAddMedia}
                    variant="button"
                    label="Choose a film"
                    className="lv-key lv-key-main"
                  />
                )}
                {onNewFilm && (
                  <button type="button" className="lv-key" onClick={onNewFilm}>
                    New film
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
        <div className="lv-play lv-play-empty" aria-hidden="true" />
      </section>
    );
  }

  return (
    <section className="lv-mid" aria-label="Picture">
      <div className="lv-stage">
        {media && !url ? (
          <p role="status">{error || urlError || "Opening video…"}</p>
        ) : (
          <div
            ref={filmRef}
            className="lv-film lv-screen"
            data-compare={!!proposal}
            style={{ "--lv-ar": resolvedAr, "--lv-cut": `${compareSplit}%` } as React.CSSProperties}
          >
            {before.dissolve > 0 && (
              <canvas ref={outgoing} width={media?.width ?? 480} height={media?.height ?? 270} aria-hidden="true" />
            )}
            <div className="lv-layer" style={beforeStyle}>
              {processing && !basePictureHidden && (
                <canvas ref={processed} width={media?.width ?? 480} height={media?.height ?? 270} aria-hidden="true" />
              )}
              <video
                ref={video}
                src={source}
                playsInline
                muted={muted}
                preload="auto"
                style={processing || basePictureHidden ? { visibility: "hidden" } : undefined}
                aria-label={media?.name ?? "Context trees sample"}
                onLoadedMetadata={(e) => {
                  e.currentTarget.currentTime = srcFrame / FPS;
                }}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onError={() => setError("The video could not be decoded.")}
                onEnded={() => {
                  if (bounded) {
                    seek(range.start);
                    togglePlay();
                  } else {
                    seek(0);
                  }
                }}
              />
              {!baseTextHidden && (
                <Titles sample={!media} {...picture(frame, accepted, undefined, srcFrame, !media)} />
              )}
            </div>
            {activeOverlays.map((item) => (
              <PictureOverlayTile
                key={item.clip.id}
                item={item}
                store={store}
                fallbackUrl={source}
                frame={frame}
                playing={playing}
              />
            ))}
            {before.caption && !baseTextHidden && (
              <span className="lv-caption" style={before.captionStyle}>
                {before.caption}
              </span>
            )}
            {layerStack &&
              activeTextClipsAt(layerStack, frame, Boolean(before.caption && !baseTextHidden)).map((item) => (
                <span
                  key={item.id}
                  className="lv-caption lv-extra-caption"
                  data-layer-id={item.layerId}
                  style={{ bottom: `${item.bottomPct}%` }}
                >
                  {item.text}
                </span>
              ))}

            {proposal && (
              <>
                <div className="lv-film-new" aria-label={`Proposed · v${proposal.revision}`}>
                  <div className="lv-layer" style={afterStyle}>
                    <canvas ref={mirror} width={media?.width ?? 480} height={media?.height ?? 270} aria-hidden="true" />
                    <Titles sample={!media} {...picture(frame, accepted, proposal, srcFrame, !media)} />
                  </div>
                  {after.caption && (
                    <span className="lv-caption" style={after.captionStyle}>
                      {after.caption}
                    </span>
                  )}
                </div>
                <span className="lv-lab lv-lab-a">Before</span>
                <span className="lv-lab lv-lab-b">New · v{proposal.revision}</span>
                <div
                  className="lv-cut"
                  role="slider"
                  tabIndex={0}
                  aria-label="Compare split"
                  aria-valuemin={4}
                  aria-valuemax={96}
                  aria-valuenow={Math.round(compareSplit)}
                  onPointerDown={startWipeDrag}
                  onKeyDown={(e) => {
                    if (e.key === "ArrowLeft") {
                      e.preventDefault();
                      onCompareSplit(clamp(compareSplit - 5, 4, 96));
                    } else if (e.key === "ArrowRight") {
                      e.preventDefault();
                      onCompareSplit(clamp(compareSplit + 5, 4, 96));
                    }
                  }}
                />
              </>
            )}
          </div>
        )}
      </div>

      <div className="lv-play">
        <button
          type="button"
          className="lv-tool"
          aria-label={proposal ? "To start of range" : "Previous frame"}
          title={proposal ? "To start of range" : "Previous frame"}
          onClick={() => seek(proposal ? range.start : frame - 1)}
        >
          <SkipBack size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="lv-tool lv-tool-big"
          aria-label={playing ? "Pause" : "Play"}
          onClick={togglePlay}
        >
          {playing ? (
            <Pause size={16} fill="currentColor" aria-hidden="true" />
          ) : (
            <Play size={16} fill="currentColor" aria-hidden="true" />
          )}
        </button>
        <button
          type="button"
          className="lv-tool"
          aria-label={proposal ? "To end of range" : "Next frame"}
          title={proposal ? "To end of range" : "Next frame"}
          onClick={() => seek(proposal ? Math.max(range.start, range.end - 1) : frame + 1)}
        >
          <SkipForward size={16} aria-hidden="true" />
        </button>
        <time title={timecode(frame)}>
          <span>{shortTime(frame)}</span> <small>/ {shortTime(total)}</small>
        </time>
        <span className="lv-g" />
        <button
          type="button"
          className="lv-tool"
          aria-label="Repeat the chosen part"
          aria-pressed={loop}
          title="Repeat the chosen part"
          onClick={() => setLoop((v) => !v)}
        >
          <Repeat size={15} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="lv-tool"
          aria-label={muted ? "Unmute" : "Mute"}
          title={muted ? "Unmute" : "Mute"}
          onClick={() => {
            if (muted) enableAudio();
            setMuted((m) => !m);
          }}
        >
          {muted ? <VolumeX size={16} aria-hidden="true" /> : <Volume2 size={16} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="lv-tool"
          aria-label="Fullscreen"
          title="Whole screen"
          onClick={(e) => {
            if (document.fullscreenElement) {
              void document.exitFullscreen();
            } else {
              void e.currentTarget.closest(".lv-mid")?.requestFullscreen?.().catch(() =>
                setError("Fullscreen unavailable."),
              );
            }
          }}
        >
          <Maximize size={15} aria-hidden="true" />
        </button>
      </div>

      {proposal && (
        <div className="lv-decide" role="region" aria-label="Compare decision">
          <AgentFace name={proposalAgentName} seed={proposal.delivery?.agentId || proposalAgentName} />
          <p>
            <b>{proposalAgentName}</b>{" "}
            {proposal.summary
              ? proposal.summary
              : proposal.anchor
                ? [
                    proposal.title,
                    proposal.effects?.caption,
                    proposal.effects?.groups.includes("Picture") ? "Picture adjusted." : "",
                    proposal.fork ? `Fork at ${shortTime(proposal.cue ?? proposal.start)}.` : "",
                  ]
                    .filter(Boolean)
                    .join(" ") || "has changed it."
                : `Start the fork on the spoken cue at ${shortTime(proposal.cue ?? proposal.start)}. Hold the title above it.`}
            {proposalOutdated && <span className="lv-outdated"> · Cut changed, proposal out of date</span>}
          </p>
          <button type="button" className="lv-key lv-key-bare" onClick={onKeepBefore}>
            Keep it as it was
          </button>
          <button type="button" className="lv-key" onClick={onAskAgain}>
            Ask again
          </button>
          <button
            type="button"
            className="lv-key lv-key-main"
            disabled={proposalOutdated}
            onClick={onAcceptProposal}
          >
            Use it
          </button>
        </div>
      )}

      {(error || stemError) && (
        <p className="lv-stage-err" role="alert">
          {error || stemError}
        </p>
      )}
    </section>
  );
}
