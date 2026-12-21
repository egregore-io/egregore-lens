import { useEffect, useRef, useState } from "react";
import type { ProjectClosePolicy, ProjectSyncConfig } from "@/runtime/types/projects";
import { Button } from "@/ui/design/primitives";
import {
  boardIntentCurrent, captureBoardIntent, currentActionItemsDoor, currentActionItemsVisit,
  dispatchBoardGesture,
} from "@/ui/extensions/host";

type Policy = { projectId: string; policy: ProjectClosePolicy };
type Result<T> = { ok: true } & T | { ok: false; message: string };
type Door = NonNullable<ReturnType<typeof currentActionItemsDoor>>;

function usePolicy<T>(id: string, read: (door: Door, id: string) => Promise<Result<T>> | undefined, scope = "") {
  const door = currentActionItemsDoor();
  const visit = currentActionItemsVisit();
  const [snapshot, set] = useState<{ door: Door; id: string; visit: typeof visit; data: T }>();
  const [error, fail] = useState("");
  const [busy, saving] = useState(false);
  const submitted = useRef(false);
  useEffect(() => {
    if (!door) return;
    let live = true;
    fail("");
    void Promise.resolve().then(() => read(door, id)).then(result => {
      if (!live) return;
      if (!result?.ok) fail(result?.message || "Configuration unavailable.");
      else set({ door, id, visit, data: result });
    }).catch(() => { if (live) fail("Could not load configuration."); });
    return () => { live = false; };
  }, [door, id, visit, read]);
  const data = snapshot && snapshot.door === door && snapshot.visit === visit && snapshot.id === id ? snapshot.data : null;
  const intent = captureBoardIntent(scope, id);
  async function write(apply: (door: Door) => Promise<Result<T>> | undefined) {
    if (!door || !data || submitted.current || !boardIntentCurrent(intent)) return;
    submitted.current = true;
    saving(true);
    fail("");
    try {
      const result = await dispatchBoardGesture(intent, async () => {
        const answer = await apply(door);
        if (!answer?.ok) throw new Error(answer?.message || "Setting unavailable.");
        return answer;
      }, { writable: () => currentActionItemsDoor() === door ? null : "Board changed." });
      if (boardIntentCurrent(intent)) set({ door, id, visit, data: result });
    } catch {
      if (boardIntentCurrent(intent)) fail("Could not save changes. Check your permissions and retry.");
    } finally {
      submitted.current = false;
      saving(false);
    }
  }
  return { data, busy, write, error };
}

const readSync = (door: Door, id: string) => door.getSyncConfig?.(id);
const readClose = (door: Door, id: string) => door.getClosePolicy?.(id);

export function ProjectSync({ pluginId, name, workspace = false }: { pluginId: string; name: string; workspace?: boolean }) {
  const { data, write, error, busy } = usePolicy<ProjectSyncConfig>(pluginId, readSync);
  const replica = data?.mode === "local_only" ? "Local copy" : data?.replicaStatus || "No replica connected";
  const lastSync = data?.lastSyncMs ? new Date(data.lastSyncMs).toLocaleString() : "Never synced";
  return <section>
    <label>{workspace ? "Sync mode" : "Sync · " + name}
      <select disabled={!data || busy} value={data?.mode ?? ""} onChange={event => {
        const mode = event.target.value as ProjectSyncConfig["mode"];
        void write(door => door.setSyncConfig?.(pluginId, mode));
      }}>
        {!data && <option value="">Unavailable</option>}
        <option value="local_only">Local only</option>
        <option value="egregore_sync">Egregore Sync</option>
        <option value="self_hosted">Self-hosted</option>
      </select>
    </label>
    {data && (workspace ? <dl>
      <div><dt>Replica</dt><dd>{replica}</dd></div>
      <div><dt>Last sync</dt><dd>{lastSync}</dd></div>
      <div><dt>Conflicts</dt><dd>{data.conflictsCount}</dd></div>
    </dl> : <>
      <p>{replica} · {lastSync}</p>
      <small className="project-status" data-warning={!!data.conflictsCount}>{data.conflictsCount} conflicts</small>
      <details><summary>Sync details</summary>Leaving sync keeps all local data. Board and Projects sync independently.</details>
    </>)}
    {error && <p role="alert">{error}</p>}
  </section>;
}

export function ClosePolicy({ projectId }: { projectId: string }) {
  const { data, write, error, busy } = usePolicy<Policy>(projectId, readClose, projectId);
  return <details>
    <summary>Close policy</summary>
    {data && <form key={JSON.stringify(data.policy)} onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const kinds = (key: string) => String(form.get(key)).split(",").map(x => x.trim()).filter(Boolean);
      void write(door => door.setClosePolicy?.(projectId, {
        ...data.policy, oversightOnlyKinds: kinds("oversight"), pmAllowedKinds: kinds("pm"),
      }));
    }}>
      <label>Oversight only<input name="oversight" defaultValue={data.policy.oversightOnlyKinds.join(", ")} /></label>
      <label>PM allowed<input name="pm" defaultValue={data.policy.pmAllowedKinds.join(", ")} /></label>
      <Button type="submit" size="sm" disabled={busy}>Save close policy</Button>
    </form>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
