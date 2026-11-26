import type { ActionTrack, PersistedActionItem } from "@/runtime/types/projects";
import { knownActionItemKind, countedActionItems } from "@/ui/extensions/host";

type Progress = { id: string | null; name: string; done: number; review: number; active: number; remaining: number; unknown: number; total: number };

function empty(id: string | null, name: string): Progress {
  return { id, name, done: 0, review: 0, active: 0, remaining: 0, unknown: 0, total: 0 };
}

export function overviewTracks(projectId: string, tracks: readonly ActionTrack[], items: readonly PersistedActionItem[]): Progress[] {
  const projectTracks = tracks.filter(track => track.project_id === projectId)
    .sort((a, b) => a.position - b.position || a.created_at - b.created_at);
  const archived = new Set(projectTracks.filter(track => track.state === "archived").map(track => track.id));
  const buckets = new Map(projectTracks.filter(track => track.state === "active").map(track => [track.id, empty(track.id, track.name)]));
  const none = empty(null, "No track");
  for (const item of countedActionItems(items.filter(ticket => ticket.egregoreProjectId === projectId))) {
    const kind = knownActionItemKind(item);
    if (kind === "dropped" || (item.trackId && archived.has(item.trackId))) continue;
    const bucket = (item.trackId && buckets.get(item.trackId)) || none;
    bucket.total++;
    if (kind === "done" || kind === "review" || kind === "active") bucket[kind]++;
    else if (kind === null) bucket.unknown++;
    else bucket.remaining++;
  }
  return [...buckets.values(), ...(none.total ? [none] : [])];
}
