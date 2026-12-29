import type { Cut } from "./composition";
import { FPS, shortClock, type Span } from "./cut";
import { exportOptions } from "./exportOptions";
import { Output, Previous, type Job } from "./Jobs";
import type { Project } from "./Project";
import type { VideoStorage } from "./storage";

const stamp = (frame: number) => shortClock(frame);

const SHAPES: Array<{ value: string; label: string; w: number; h: number }> = [
  { value: "Landscape", label: "Wide", w: 16, h: 9 },
  { value: "Square", label: "Square", w: 11, h: 11 },
  { value: "Vertical", label: "Upright", w: 8, h: 14 },
];

type Props = {
  open: boolean;
  project: Project;
  cut: Cut;
  range: Span;
  duration: number;
  job?: Job;
  outputs?: Job[];
  showAllOutputs: boolean;
  onShowAllOutputs: (show: boolean) => void;
  busy: boolean;
  store?: VideoStorage;
  error: string;
  onChange: (project: Project) => void;
  onStartExport: () => void;
  onCancelExport: () => void;
  onOpenStoryboard: () => void;
};

export function ExportPopover({
  open,
  project: p,
  cut,
  range,
  duration,
  job,
  outputs = [],
  showAllOutputs,
  onShowAllOutputs,
  busy,
  store,
  error,
  onChange,
  onStartExport,
  onCancelExport,
  onOpenStoryboard,
}: Props) {
  if (!open) return null;

  const opts = exportOptions(p, range, cut);
  const inFlight = job?.status === "provisioning" || job?.status === "queued" || job?.status === "running";
  const shapeVal = p.preset === "Source" ? "Landscape" : p.preset;
  const visibleOutputs = showAllOutputs ? outputs : outputs.slice(0, 3);
  const hasMoreOutputs = outputs.length > 3 && !showAllOutputs;
  const blockedReason = !p.approved
    ? "Approve the storyboard and direction before saving."
    : !store
      ? "Open this film in Lens to save an MP4."
      : error
        ? error
        : "";

  return (
    <div className="lv-pop" role="dialog" aria-label="Export">
      <h3>Export</h3>

      <h4>Shape</h4>
      <div className="lv-seg" role="group" aria-label="Export shape">
        {SHAPES.map((s) => (
          <button
            key={s.value}
            type="button"
            aria-pressed={shapeVal === s.value}
            onClick={() => onChange({ ...p, preset: s.value })}
          >
            <i className="lv-shape" style={{ width: `${s.w}px`, height: `${s.h}px` }} aria-hidden="true" />
            {s.label}
          </button>
        ))}
      </div>

      <h4>What</h4>
      <div className="lv-seg" role="group" aria-label="Export range">
        <button
          type="button"
          aria-pressed={(p.exportSource ?? "full") === "full"}
          onClick={() => onChange({ ...p, exportSource: "full" })}
        >
          The whole film ({stamp(duration)})
        </button>
        <button
          type="button"
          aria-pressed={p.exportSource === "selection"}
          onClick={() => onChange({ ...p, exportSource: "selection" })}
        >
          The chosen part ({stamp(range.end - range.start)})
        </button>
      </div>

      <h4>Size</h4>
      <div className="lv-seg" role="group" aria-label="Export size">
        {[
          { val: 720 as const, label: "720p" },
          { val: 1080 as const, label: "1080p" },
          { val: undefined, label: "As it is" },
        ].map((item) => (
          <button
            key={item.label}
            type="button"
            aria-pressed={(p.resolution ?? undefined) === item.val}
            onClick={() => onChange({ ...p, resolution: item.val })}
          >
            {item.label}
          </button>
        ))}
      </div>
      <p className="lv-hint lv-size-hint">
        {opts.width} × {opts.height}
      </p>

      <h4>Frame rate</h4>
      <div className="lv-seg" role="group" aria-label="Frame rate">
        {([24, 30, 60] as const).map((rate) => (
          <button
            key={rate}
            type="button"
            aria-pressed={(p.fps ?? FPS) === rate}
            onClick={() => onChange({ ...p, fps: rate })}
          >
            {rate} fps
          </button>
        ))}
      </div>

      <h4>Captions</h4>
      <div className="lv-seg" role="group" aria-label="Export captions">
        {(
          [
            ["Burn in", "In the picture"],
            ["Sidecar", "As a file"],
            ["None", "None"],
          ] as const
        ).map(([val, label]) => (
          <button
            key={val}
            type="button"
            aria-pressed={(p.captions ?? "Burn in") === val}
            onClick={() => onChange({ ...p, captions: val })}
          >
            {label}
          </button>
        ))}
      </div>

      {blockedReason && (
        <div className="lv-pop-meta">
          {!p.approved ? (
            <button type="button" className="lv-link-btn" onClick={onOpenStoryboard}>
              {blockedReason}
            </button>
          ) : (
            <p className="lv-hint">{blockedReason}</p>
          )}
        </div>
      )}

      <div className="lv-pop-actions">
        {inFlight ? (
          <button type="button" className="lv-key lv-pop-full" onClick={onCancelExport}>
            Cancel export
          </button>
        ) : (
          <button
            type="button"
            className="lv-key lv-key-main lv-pop-full"
            disabled={!p.approved || busy || !store || !!error}
            onClick={onStartExport}
          >
            {job?.status === "failed" || job?.status === "cancelled" ? "Retry export" : "Save as MP4"}
          </button>
        )}
      </div>

      <div className="lv-pop-queue">
        <h4>Exports</h4>
        {job ? <Output job={job} store={store} /> : <p className="lv-hint">No exports yet.</p>}
        {visibleOutputs.map((item) => (
          <Previous key={item.output ?? item.jobId} job={item} store={store} />
        ))}
        {hasMoreOutputs && (
          <button
            type="button"
            className="lv-link-btn"
            onClick={() => onShowAllOutputs(true)}
          >
            Show all ({outputs.length})
          </button>
        )}
      </div>
    </div>
  );
}
