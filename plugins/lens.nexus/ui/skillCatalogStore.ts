/**
 * Per-kind store for installed skill packs and workspace skill metadata
 * (`skill_packs` + `skill_shelf` + on-demand `skill_read`), keyed per `NexusUi`.
 *
 * Shared across the Attach Skills sub-page and Agent Page so multiple mounted
 * views share ONE catalog read and ONE state snapshot. Filled by a single named
 * adapter (`createLegacySkillCatalogAdapter`), renewed strictly by invalidation
 * events and `NexusStore` `sourceEpoch` — never by reopening a view. A failed
 * read retries once on a subsequent open.
 *
 * Bridge seam: replace `createLegacySkillCatalogAdapter` once the local
 * Nexus -> Lens bridge streams installed skill packs and skill metadata.
 */

import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { NexusUi } from "./runtime";
import { readPacks, type FoundPack, type Pack } from "./toolShelf/packShelf";
import type { FoundSkill, SkillText } from "./toolShelf/skillShelf";
import { subscribeAgentGrantsInvalidation } from "./warmUiCache";

export const SKILL_CATALOG_CHANGED = "lens:nexus-skill-catalog-changed";

export type SkillCatalogReadResult = Readonly<{
  packs: readonly Pack[];
  foundSkills: readonly FoundSkill[];
  readFailed?: boolean;
}>;

export type SkillCatalogAdapter = Readonly<{
  readCatalog: (folders: readonly string[]) => Promise<SkillCatalogReadResult>;
  readSkillText?: (
    skillId: string,
    folders: readonly string[],
  ) => Promise<SkillText | null>;
  subscribeInvalidation: (listener: () => void) => () => void;
}>;

export type SkillCatalogStoreSnapshot = Readonly<{
  status: "idle" | "loading" | "ready" | "unavailable";
  packs: readonly Pack[];
  foundSkills: readonly FoundSkill[];
  skillTextById: Readonly<Record<string, SkillText | null>>;
  revision: number;
}>;

const EMPTY_PACKS: readonly Pack[] = [];
const EMPTY_SKILLS: readonly FoundSkill[] = [];
const EMPTY_TEXTS: Readonly<Record<string, SkillText | null>> = {};

const INITIAL_SNAPSHOT: SkillCatalogStoreSnapshot = {
  status: "idle",
  packs: EMPTY_PACKS,
  foundSkills: EMPTY_SKILLS,
  skillTextById: EMPTY_TEXTS,
  revision: 0,
};

export function createLegacySkillCatalogAdapter(
  ui: NexusUi,
): SkillCatalogAdapter {
  return {
    async readCatalog(folders) {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") {
        return { packs: EMPTY_PACKS, foundSkills: EMPTY_SKILLS, readFailed: true };
      }
      let readFailed = false;
      const [packsRes, skillsRes] = await Promise.all([
        invoke<{ packs?: FoundPack[] }>("skill_packs", {}).catch(() => {
          readFailed = true;
          return null;
        }),
        invoke<{ skills?: FoundSkill[] }>("skill_shelf", {
          folders: [...folders],
        }).catch(() => {
          readFailed = true;
          return null;
        }),
      ]);
      const packs = Array.isArray(packsRes?.packs)
        ? readPacks(packsRes.packs)
        : EMPTY_PACKS;
      const foundSkills = Array.isArray(skillsRes?.skills)
        ? skillsRes.skills
        : EMPTY_SKILLS;
      return { packs, foundSkills, readFailed };
    },

    async readSkillText(skillId, folders) {
      const invoke = ui.ctx?.backend?.invoke;
      if (typeof invoke !== "function") return null;
      try {
        return await invoke<SkillText>("skill_read", {
          id: skillId,
          folders: [...folders],
        });
      } catch {
        return null;
      }
    },

    subscribeInvalidation(listener) {
      const onChanged = () => listener();
      if (typeof window !== "undefined") {
        window.addEventListener(SKILL_CATALOG_CHANGED, onChanged);
      }
      const offGrants = subscribeAgentGrantsInvalidation(ui, listener);
      let lastEpoch =
        typeof ui.store?.getSnapshot === "function"
          ? ui.store.getSnapshot().sourceEpoch
          : undefined;
      const offStore =
        typeof ui.store?.subscribe === "function"
          ? ui.store.subscribe(() => {
              const nextEpoch = ui.store.getSnapshot().sourceEpoch;
              if (nextEpoch !== lastEpoch) {
                lastEpoch = nextEpoch;
                listener();
              }
            })
          : () => {};

      return () => {
        if (typeof window !== "undefined") {
          window.removeEventListener(SKILL_CATALOG_CHANGED, onChanged);
        }
        offGrants();
        offStore();
      };
    },
  };
}

export class SkillCatalogStore {
  private snapshot: SkillCatalogStoreSnapshot = INITIAL_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private folders: readonly string[] = [];
  private foldersKey = "";
  private inFlight: Promise<void> | null = null;
  private failed = false;
  private generation = 0;
  private readonly textInFlight = new Set<string>();
  private readonly unsubInvalidation: () => void;

  constructor(private readonly adapter: SkillCatalogAdapter) {
    this.unsubInvalidation = adapter.subscribeInvalidation(() => {
      this.invalidate();
    });
  }

  dispose(): void {
    this.unsubInvalidation();
    this.listeners.clear();
  }

  getSnapshot = (): SkillCatalogStoreSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }

  ensureLoaded(folders: readonly string[]): void {
    const sorted = [...new Set(folders.filter(Boolean))].sort();
    const key = sorted.join("\n");
    const changed = this.foldersKey !== "" && this.foldersKey !== key;
    this.folders = sorted;
    this.foldersKey = key;

    if (this.inFlight && !changed) return;
    if (this.snapshot.status === "ready" && !this.failed && !changed) return;
    if (this.snapshot.status === "loading" && !changed) return;
    void this.fetch(sorted);
  }

  ensureSkillText(skillId: string): void {
    if (!skillId || !this.adapter.readSkillText) return;
    if (Object.prototype.hasOwnProperty.call(this.snapshot.skillTextById, skillId)) {
      return;
    }
    if (this.textInFlight.has(skillId)) return;
    this.textInFlight.add(skillId);
    const gen = this.generation;
    void this.adapter
      .readSkillText(skillId, this.folders)
      .then((text) => {
        this.textInFlight.delete(skillId);
        if (gen !== this.generation) return;
        this.snapshot = {
          ...this.snapshot,
          skillTextById: {
            ...this.snapshot.skillTextById,
            [skillId]: text,
          },
          revision: this.snapshot.revision + 1,
        };
        this.emit();
      })
      .catch(() => {
        this.textInFlight.delete(skillId);
      });
  }

  invalidate(): void {
    this.generation += 1;
    this.inFlight = null;
    this.textInFlight.clear();
    if (this.listeners.size > 0) {
      void this.fetch(this.folders);
    } else {
      this.failed = false;
      this.snapshot = INITIAL_SNAPSHOT;
    }
  }

  private fetch(folders: readonly string[]): Promise<void> {
    const gen = ++this.generation;
    if (this.snapshot.status === "idle") {
      this.snapshot = {
        status: "loading",
        packs: EMPTY_PACKS,
        foundSkills: EMPTY_SKILLS,
        skillTextById: EMPTY_TEXTS,
        revision: this.snapshot.revision + 1,
      };
      this.emit();
    }
    const task = this.adapter
      .readCatalog(folders)
      .then((result) => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = Boolean(result.readFailed);
        const hasAny = result.packs.length > 0 || result.foundSkills.length > 0;
        this.snapshot = {
          status: result.readFailed && !hasAny ? "unavailable" : "ready",
          packs: result.packs,
          foundSkills: result.foundSkills,
          skillTextById: EMPTY_TEXTS,
          revision: this.snapshot.revision + 1,
        };
        this.emit();
      })
      .catch(() => {
        if (gen !== this.generation) return;
        this.inFlight = null;
        this.failed = true;
        this.snapshot = {
          status: "unavailable",
          packs: this.snapshot.packs,
          foundSkills: this.snapshot.foundSkills,
          skillTextById: this.snapshot.skillTextById,
          revision: this.snapshot.revision + 1,
        };
        this.emit();
      });
    this.inFlight = task;
    return task;
  }
}

const storesByUi = new WeakMap<NexusUi, SkillCatalogStore>();
const testStoresByUi = new WeakMap<NexusUi, SkillCatalogStore>();

export function setSkillCatalogStoreForTest(
  ui: NexusUi,
  store: SkillCatalogStore | null,
): void {
  const prev = testStoresByUi.get(ui);
  if (prev && prev !== store) prev.dispose();
  if (store) testStoresByUi.set(ui, store);
  else testStoresByUi.delete(ui);
}

export function getSkillCatalogStore(ui: NexusUi): SkillCatalogStore {
  const override = testStoresByUi.get(ui);
  if (override) return override;
  let store = storesByUi.get(ui);
  if (!store) {
    store = new SkillCatalogStore(createLegacySkillCatalogAdapter(ui));
    storesByUi.set(ui, store);
  }
  return store;
}

export function useSkillCatalogFact(
  ui: NexusUi,
  folders: readonly string[],
  options?: { enabled?: boolean },
): SkillCatalogStoreSnapshot {
  const enabled = options?.enabled !== false;
  const store = useMemo(() => getSkillCatalogStore(ui), [ui]);
  const snapshot = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    () => INITIAL_SNAPSHOT,
  );
  const foldersKey = useMemo(
    () => [...new Set(folders.filter(Boolean))].sort().join("\n"),
    [folders],
  );

  useEffect(() => {
    if (!enabled) return;
    store.ensureLoaded(foldersKey ? foldersKey.split("\n") : []);
  }, [store, enabled, foldersKey]);

  return snapshot;
}
