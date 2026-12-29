import { useEffect, useState } from "react";
import type { LensPlugin, PluginContext } from "@lens/plugin";
import "./runs.css";

type Run = {
  id: string;
  label: string;
  backend: string;
  status: "queued" | "running" | "passed" | "failed" | "cancelled" | "unknown";
  pin: string | null;
  seconds: number | null;
  passed: number | null;
  failed: number | null;
};
type Snapshot = { runs: Run[]; truncated: boolean };
type Latest = { chip: { kind: "build_run"; label: string } | null };

function duration(seconds: number | null) {
  if (seconds == null) return "—";
  return Math.floor(seconds / 60) + "m " + String(seconds % 60).padStart(2, "0") + "s";
}

export function Runs({ ticket, backend, compact = false }: {
  ticket: string; backend: PluginContext["backend"]; compact?: boolean;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [latest, setLatest] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [revision, refresh] = useState(0);

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        if (compact) {
          const { chip } = await backend.invoke<Latest>("chip", { ticket }, { read: true });
          if (disposed) return;
          setLatest(chip?.kind === "build_run" && typeof chip.label === "string" ? chip.label : undefined);
          timer = setTimeout(load, 30000);
          return;
        }
        const data = await backend.invoke<Snapshot>("runs", { ticket }, { read: true });
        if (disposed) return;
        setSnapshot(data);
        setFailed(false);
        const active = data.runs.some(r => r.status === "running" || r.status === "queued");
        timer = setTimeout(load, active ? 5000 : 30000);
      } catch {
        if (!disposed) setFailed(true);
      }
    }
    void load();
    return () => { disposed = true; clearTimeout(timer); };
  }, [backend, ticket, compact, revision]);

  if (compact) return failed ? <span>Latest build unavailable</span> : latest ? <span>{latest}</span> : null;

  return <section className="bq-ticket-runs" aria-label="Build queue">
    <h3>Build queue</h3>
    <small>bq · Local workflow plugin</small>
    {failed && <p role="alert">Could not refresh builds. <button type="button" onClick={() => refresh(n => n + 1)}>Retry</button></p>}
    {!failed && !snapshot && <p role="status">Loading builds…</p>}
    {snapshot?.runs.length === 0 && <p>No recent builds linked to {ticket}.</p>}
    {snapshot?.runs.map(run => <article key={run.id}>
      <div><strong>{run.label}</strong><span data-result={run.status}>{run.status}</span></div>
      <div><button type="button" onClick={() => void navigator.clipboard?.writeText?.(`Run ID: ${run.id}`)}>Copy details</button><span>{run.backend}</span>
        <code>{duration(run.seconds)}</code>
      </div>
      {(run.pin || run.passed !== null || run.failed !== null) && <div>
        {run.pin && <code title={run.pin}>@ {run.pin.slice(0, 9)}</code>}
        {run.passed !== null && <span>{run.passed} passed</span>}
        {run.failed !== null && <span>{run.failed} failed</span>}
      </div>}
    </article>)}
    {snapshot?.truncated && <small>Showing recent runs only.</small>}
  </section>;
}

const plugin: LensPlugin = {
  activate(ctx) {
    ctx.surfaces.bind("ticket-builds", ({ params }) => {
      const ticket = params.ticket;
      return typeof ticket === "string" && /^T-[1-9]\d{0,15}$/.test(ticket)
        ? <Runs key={ticket} ticket={ticket} backend={ctx.backend} compact={params.compact === true} /> : null;
    });
  },
};
export default plugin;
