// Overview's Metrics section (ruling 8: the Metrics tab folds into Overview;
// v27 draws it as a folded row, "Metrics · last 24 hours", that opens to the
// figures). The runtime reports none of the three figures yet, so each says
// why it is missing instead of showing a number.
import { useId, useState } from "react";
import { ChevronDown, Gauge } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import "./control-center-tabs.css";

export function ProjectMetricsSection({ sessionCount, onStatistics }: { onStatistics?(): void; sessionCount: number | null }) {
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  return (
    <section className="lens-projects-metrics-section" aria-label="Project metrics" data-open={open ? "true" : "false"}>
      <button
        type="button"
        className="lens-projects-metrics-summary"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={() => setOpen((current) => !current)}
      >
        <Gauge aria-hidden="true" className="lens-projects-button-icon" />
        <span className="lens-projects-metrics-title">Metrics</span>
        <span className="lens-projects-metrics-window">last 24 hours</span>
        <span className="lens-projects-metrics-glance" aria-hidden="true">
          — tokens · — tool calls · context —
        </span>
        <ChevronDown aria-hidden="true" className="lens-projects-metrics-chevron" />
      </button>
      <ProjectMetricsFigures id={bodyId} hidden={!open} sessionCount={sessionCount} />
      {open && onStatistics && <Button variant="quiet" onClick={onStatistics}>Project statistics ↗</Button>}
    </section>
  );
}

/** The three figures (Overview's Metrics section and its widget). */
export function ProjectMetricsFigures({
  sessionCount,
  id,
  hidden,
}: {
  sessionCount: number | null;
  id?: string;
  hidden?: boolean;
}) {
  return (
    <div id={id} className="lens-projects-metrics" hidden={hidden}>
      <article>
        <span>Tokens · 24h</span>
        <strong>—</strong>
        <small>
          24-hour token usage unavailable{sessionCount !== null &&
            ` for ${sessionCount} project ${sessionCount === 1 ? "session" : "sessions"}`}
        </small>
      </article>
      <article>
        <span>Tool calls</span>
        <strong>—</strong>
        <small>Not reported by the current session projection</small>
      </article>
      <article>
        <span>Context budget</span>
        <strong>—</strong>
        <small>Shown when the active provider reports a budget</small>
      </article>
    </div>
  );
}
