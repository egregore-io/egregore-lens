import type { ProviderGroup } from "@/lib/types";

// Pure filter/cap logic for the composer model picker, extracted so it can be
// unit-tested. The models.dev catalog is ~5k offerings across ~150 providers;
// rendering them all in a Radix menu (no virtualization) made search janky, so
// the picker filters against a precomputed key and renders at most a cap.

export interface ModelSearchRow {
  model: ProviderGroup["models"][number];
  /** Lowercased "provider label id" — precomputed once so each keystroke is a
   *  plain substring test, not a per-row array/join/lowercase. */
  key: string;
}

export interface ModelSearchIndex {
  group: ProviderGroup;
  rows: ModelSearchRow[];
}

export function prioritizeProviderGroups(
  groups: readonly ProviderGroup[],
  preferredProviders: readonly string[] = [],
): ProviderGroup[] {
  const priorities = new Map<string, number>();
  preferredProviders.forEach((provider, index) => {
    if (!priorities.has(provider)) priorities.set(provider, index);
  });

  return groups
    .map((group, index) => ({
      group,
      index,
      priority: priorities.get(group.provider) ?? preferredProviders.length,
    }))
    .sort((left, right) =>
      left.priority === right.priority
        ? left.index - right.index
        : left.priority - right.priority,
    )
    .map(({ group }) => group);
}

export function buildModelSearchIndex(groups: ProviderGroup[]): ModelSearchIndex[] {
  return groups.map((group) => ({
    group,
    rows: group.models.map((model) => ({
      model,
      key: `${group.provider} ${model.label} ${model.id} ${model.version ?? ""}`.toLowerCase(),
    })),
  }));
}

export interface ModelSelection {
  /** Groups with their (capped) matching models, ready to render. */
  filteredGroups: ProviderGroup[];
  /** Total offerings that matched, BEFORE the cap (for "showing N of M"). */
  totalMatches: number;
  /** How many are actually included in filteredGroups (always <= cap). */
  shownMatches: number;
}

// Filter `index` by a pre-normalized (trimmed + lowercased) query, then keep at
// most `cap` matches FLAT across groups. An empty query matches everything and
// is still capped — so opening the picker never mounts the whole catalog.
export function selectModels(
  index: ModelSearchIndex[],
  normalizedQuery: string,
  cap: number,
): ModelSelection {
  const filteredGroups: ProviderGroup[] = [];
  let totalMatches = 0;
  let shownMatches = 0;
  for (const { group, rows } of index) {
    const models: ProviderGroup["models"] = [];
    for (const { model, key } of rows) {
      if (normalizedQuery && !key.includes(normalizedQuery)) continue;
      totalMatches += 1;
      if (shownMatches < cap) {
        models.push(model);
        shownMatches += 1;
      }
    }
    if (models.length > 0) filteredGroups.push({ ...group, models });
  }
  return { filteredGroups, totalMatches, shownMatches };
}

const plain = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");

/** What a row says: the name first and whole. Where the model comes from stands beside it once,
 *  and the id only when it tells more than the name does. */
export function modelRowText(model: ProviderGroup["models"][number]): { name: string; beside?: string } {
  const from = model.id.slice(0, model.id.lastIndexOf("/") + 1);
  const name = from && model.label.length > from.length && model.label.toLowerCase().startsWith(from.toLowerCase())
    ? model.label.slice(from.length)
    : model.label;
  if (model.version) return { name, beside: model.version };
  if (plain(model.id.slice(from.length)) === plain(name)) return { name, beside: from.slice(0, -1) || undefined };
  return { name, beside: model.id };
}
