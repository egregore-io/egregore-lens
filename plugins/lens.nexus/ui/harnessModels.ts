import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HarnessModel, HarnessModels, LaunchableHarness } from "./model";
import { useKeyChange } from "./opencodeKeys";
import type { NexusUi } from "./runtime";

/** What the person picked for a program: `model` null is "let the program decide". */
export type ModelPick = { model: string | null; effort?: string };
export type FirstModel = {
  kind: LaunchableHarness;
  list: HarnessModels;
  /** The chosen model, or null while the program decides. */
  current: HarnessModel | null;
  effort: string | undefined;
  /** The program has a list to choose from, or can have one after a sign-in or a moment. */
  choosable: boolean;
  /** What to send with the launch. */
  launch: { model?: string; effort?: string };
  /** A key was saved or removed, and Nexus is still reading what that changed. */
  settling: boolean;
  choose(pick: ModelPick): void;
};

const KEY = "lens.first-chat.models.v1";
const ASK_AGAIN_MS = 1500;
const TRIES = 12;
/** The last key change some page has read the models for. A page opened later starts from there. */
let settled = 0;

function readPicks(): Partial<Record<string, ModelPick>> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).flatMap(([kind, pick]) => {
      const { model, effort } = (pick ?? {}) as { model?: unknown; effort?: unknown };
      if (model !== null && typeof model !== "string") return [];
      return [[kind, { model, ...(typeof effort === "string" ? { effort } : {}) }]];
    }));
  } catch {
    return {};
  }
}

/** The person's choice, else the program's configured model, else the one Nexus suggests. */
export function resolveModel(list: HarnessModels, pick: ModelPick | undefined): { current: HarnessModel | null; effort?: string } {
  const find = (id: string | null | undefined) => list.models.find(model => model.id === id);
  // A model that is gone falls back to the usual one, never to an error.
  const current = pick?.model === null ? null : find(pick?.model) ?? find(list.defaultModel) ?? find(list.suggestedModel) ?? null;
  const own = pick && current?.id === pick.model ? pick.effort : undefined;
  // What the program is configured to use counts only for its configured model.
  const configured = current && current.id === list.defaultModel ? list.defaultEffort : null;
  const effort = own && current?.efforts.includes(own) ? own : configured ?? current?.defaultEffort ?? undefined;
  return { current, effort: effort && current?.efforts.includes(effort) ? effort : undefined };
}

/**
 * Undefined until Nexus has answered, and always on a Nexus that cannot list models. Null: it had no list to give.
 * `signIns` counts this program's sign-ins here: each one has Nexus read the program again,
 * since its kept list is from before. A key for OpenCode does the same, and then the model
 * Nexus suggests for that maker is taken; without a suggestion the choice stays.
 */
export function useFirstModel(ui: NexusUi, kind: LaunchableHarness, source: string, enabled: boolean, signIns = 0): FirstModel | null | undefined {
  const readAfter = useRef<Partial<Record<LaunchableHarness, number>>>({});
  const [read, setRead] = useState<{ source: string; list: HarnessModels } | null>(null);
  const [none, setNone] = useState("");
  const [picks, setPicks] = useState(readPicks);
  const change = useKeyChange();
  const keyed = kind === "opencode" ? change.count : 0;
  const [seen, setSeen] = useState(settled);
  const seenNow = useRef(seen);
  const byHand = useRef(0);
  const settling = keyed > seen;
  const choose = useCallback((next: ModelPick) => setPicks(old => {
    const all = { ...old, [kind]: next };
    try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* This visit only. */ }
    return all;
  }), [kind]);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer = 0;
    let tries = 0;
    const changed = keyed > seenNow.current;
    let fresh = changed || signIns > (readAfter.current[kind] ?? 0);
    readAfter.current[kind] = signIns;
    async function ask() {
      const list = await (
        typeof ui.readHarnessModels === "function"
          ? ui.readHarnessModels<HarnessModels>(kind, fresh ? { refresh: true } : undefined)
          : ui.ctx.backend.invoke<HarnessModels | null>("harness_models", { kind, ...(fresh && { refresh: true }) }, { read: true })
      ).catch(() => null);
      if (stopped) return;
      fresh = false;
      setNone(list ? "" : source + kind);
      setRead(old => list ? { source, list } : changed && old?.source === source ? old : null);
      if (list?.refreshing && ++tries < TRIES) {
        timer = window.setTimeout(ask, ASK_AGAIN_MS);
        return;
      }
      if (!changed) return;
      const id = change.maker && list?.suggestedByProvider?.[change.maker];
      if (id && byHand.current !== keyed && list.models.some(model => model.id === id)) choose({ model: id });
      settled = Math.max(settled, keyed);
      seenNow.current = keyed;
      setSeen(keyed);
    }
    void ask();
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [ui, kind, source, enabled, signIns, keyed, change, choose]);
  const list = enabled && read?.source === source && read.list.kind === kind ? read.list : null;
  const without = enabled && none === source + kind;
  return useMemo(() => {
    if (!list || list.status === "not_installed") return list || without ? null : undefined;
    const pick = picks[kind];
    const { current, effort } = resolveModel(list, pick);
    // Without a model of the person's own, only a suggestion is sent; a configured default is the program's.
    const own = current && (pick?.model === current.id || current.id !== list.defaultModel);
    return {
      kind, list, current, effort,
      choosable: list.status !== "unsupported" && !(list.status === "ok" && list.models.length === 1 && list.models[0]!.efforts.length < 2),
      launch: { ...(own ? { model: current.id } : {}), ...(own && effort && pick?.effort === effort ? { effort } : {}) },
      settling,
      choose(next) {
        byHand.current = keyed;
        choose(next);
      },
    };
  }, [list, without, picks, kind, keyed, settling, choose]);
}

/** Whether a running chat's model is one of the program's free ones. Asked for only when it matters. */
export function useFreeModel(ui: NexusUi, kind: string | null | undefined, id: string | undefined, enabled: boolean): boolean {
  const [free, setFree] = useState<{ kind: string; ids: readonly string[] } | null>(null);
  useEffect(() => {
    if (!enabled || !kind) return;
    let stopped = false;
    void (
      typeof ui.readHarnessModels === "function"
        ? ui.readHarnessModels<HarnessModels>(kind)
        : ui.ctx.backend.invoke<HarnessModels | null>("harness_models", { kind }, { read: true })
    ).then(list => {
      if (!stopped && list?.models) setFree({ kind, ids: list.models.filter(model => model.free).map(model => model.id) });
    }, () => {});
    return () => { stopped = true; };
  }, [ui, kind, enabled]);
  return !!id && !!free && free.kind === kind && free.ids.includes(id);
}

/** Nexus refuses the pair before anything starts, and says which half. */
export function refusedModel(error: unknown): "model" | "effort" | null {
  const raw = (error instanceof Error ? error.message : typeof error === "string" ? error : "").replaceAll('\\"', '"');
  const code = /"code":\s*"(model_refused|effort_unsupported)"/.exec(raw)?.[1];
  return code === "model_refused" ? "model" : code === "effort_unsupported" ? "effort" : null;
}
