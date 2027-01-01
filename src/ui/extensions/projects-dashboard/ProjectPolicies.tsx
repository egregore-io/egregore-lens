import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { OneOf, RowGroup, SettingLine, useSettingsLook } from "@/ui/design/patterns/settingRows";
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
  const words = useSettingsLook()?.rows["projects-sync"];
  const offeredModes = (["local_only", "egregore_sync", "self_hosted"] as const).filter(
    (mode) => egregoreChatEnabled || mode !== "egregore_sync",
  );
  if (workspace && words) return <RowGroup after="Going back to this computer only keeps everything. Action Board has its own setting.">
    <SettingLine label="Sync mode" rowId="projects-sync" stacked>
      {data ? <OneOf label={words.label ?? name} value={data.mode} disabled={busy} onChange={mode => void write(door => door.setSyncConfig?.(pluginId, mode))}
        options={offeredModes.map(mode => ({ value: mode, label: words.options?.[mode] ?? mode }))} />
        : error ? "Unavailable" : null}
    </SettingLine>
    {data && <>
      <SettingLine label="Copy">{data.mode === "local_only" ? "On this computer" : data.replicaStatus || "Not connected yet"}</SettingLine>
      <SettingLine label="Last sync">{data.lastSyncMs ? lastSync : "Never"}</SettingLine>
      <SettingLine label="Changes that clash">{data.conflictsCount || "None"}</SettingLine>
    </>}
    {error && <p role="alert" data-tone="bad">{error}</p>}
  </RowGroup>;
  return <section>
    <label>{workspace ? "Sync mode" : "Sync · " + name}
      <select disabled={!data || busy} value={data?.mode ?? ""} onChange={event => {
        const mode = event.target.value as ProjectSyncConfig["mode"];
        void write(door => door.setSyncConfig?.(pluginId, mode));
      }}>
        {!data && <option value="">Unavailable</option>}
        {data && !offeredModes.includes(data.mode) ? (
          <option value={data.mode} hidden disabled />
        ) : null}
        <option value="local_only">Local only</option>
        {egregoreChatEnabled && <option value="egregore_sync">Hosted</option>}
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
  const policy = data?.policy;
  const oversight = Array.isArray(policy?.oversightOnlyKinds) ? policy.oversightOnlyKinds : [];
  const pmAllowed = Array.isArray(policy?.pmAllowedKinds) ? policy.pmAllowedKinds : [];
  return <details>
    <summary>Close policy</summary>
    {policy && <form key={JSON.stringify(policy)} onSubmit={event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const kinds = (key: string) => String(form.get(key)).split(",").map(x => x.trim()).filter(Boolean);
      void write(door => door.setClosePolicy?.(projectId, {
        ...policy, oversightOnlyKinds: kinds("oversight"), pmAllowedKinds: kinds("pm"),
      }));
    }}>
      <label>Oversight only<input name="oversight" defaultValue={oversight.join(", ")} /></label>
      <label>PM allowed<input name="pm" defaultValue={pmAllowed.join(", ")} /></label>
      <Button type="submit" size="sm" disabled={busy}>Save close policy</Button>
    </form>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
