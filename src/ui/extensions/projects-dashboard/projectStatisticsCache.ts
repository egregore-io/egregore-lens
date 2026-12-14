import { readProjectStatistics, type ProjectStatisticsSnapshot as Snapshot } from "@/ui/extensions/host";

type Entry = { value?: Snapshot; revision?: string; pending?: Promise<Snapshot> };
const caches = new WeakMap<object, Map<string, Entry>>();

/** The owner is a single Board provider. A different binding cannot see its rows. */
export function statisticsQuery(owner: object | undefined, project: string, days: 7 | 14, timezone: string) {
  const key = JSON.stringify([project, days, timezone]);
  const cache = owner ? caches.get(owner) ?? new Map<string, Entry>() : undefined;
  if (cache && owner) caches.set(owner, cache);
  return {
    peek: () => cache?.get(key)?.value,
    load(revision: string, force = false) {
      const previous = cache?.get(key);
      if (!force && previous?.revision === revision) {
        if (previous.pending) return previous.pending;
        if (previous.value) return Promise.resolve(previous.value);
      }
      const next: Entry = { value: previous?.value, revision };
      const request = readProjectStatistics(project, days, timezone).then(result => {
        if (result.project_id !== project || result.days !== days || result.timezone !== timezone) {
          throw new Error("Statistics do not belong to this project or period.");
        }
        next.value = result;
        return result;
      }).catch(error => {
        next.revision = undefined;
        throw error;
      }).finally(() => { next.pending = undefined; });
      next.pending = request;
      // Replacing the entry also fences late responses from a superseded read.
      if (cache) {
        cache.delete(key);
        cache.set(key, next);
        if (cache.size > 24) cache.delete(cache.keys().next().value!);
      }
      return request;
    },
  };
}
