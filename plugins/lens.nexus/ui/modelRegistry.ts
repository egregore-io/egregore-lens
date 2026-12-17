import { readReplica } from "@/lib/phoneReplica";
import { subscribePhoneCacheReset } from "@/lib/phoneCache";
import type { PluginContext } from "./plugin-api";

export type RegisteredModel = {
  name: string;
  type: string;
  location: string;
  enabled: boolean;
  revision: string;
  disabledReason?: "disabled" | "api_key_unsupported" | null;
};
export type ModelRegistry = { models: RegisteredModel[] };
type Backend = PluginContext["backend"];
type Listener = (registry: ModelRegistry) => void;
type State = {
  listeners: Set<Listener>;
  current?: ModelRegistry;
  pending?: Promise<ModelRegistry>;
  epoch: number;
  dirty?: boolean;
};
const states = new WeakMap<Backend, State>();
function stateFor(backend: Backend) {
  let state = states.get(backend);
  if (!state) {
    state = { listeners: new Set(), epoch: 0 };
    states.set(backend, state);
  }
  return state;
}
function publish(state: State, result: ModelRegistry) {
  state.current = result;
  state.listeners.forEach(listener => listener(result));
}
function refresh(backend: Backend, state: State) {
  if (state.pending) {
    state.dirty = true;
    return state.pending;
  }
  const epoch = state.epoch;
  state.pending = (async () => {
    for (;;) {
      state.dirty = false;
      const result = await backend.invoke<ModelRegistry>("model_registry", {}, { read: true });
      if (state.epoch !== epoch) throw new Error("Registry cleared");
      if (state.dirty) continue;
      publish(state, result);
      return result;
    }
  })().finally(() => { if (state.epoch === epoch) state.pending = undefined; });
  return state.pending;
}
export function getRegistry(backend: Backend): Promise<ModelRegistry> {
  const state = stateFor(backend);
  return state.pending ?? (state.current ? Promise.resolve(state.current) : refresh(backend, state));
}
export function subscribeRegistry(backend: Backend, listener: Listener): () => void {
  const state = stateFor(backend);
  state.listeners.add(listener);
  if (state.current) listener(state.current);
  else void getRegistry(backend).catch(() => {});
  return () => { state.listeners.delete(listener); };
}

export function startRegistry({ backend, lanes }: PluginContext): () => void {
  if (!lanes) return () => {};
  const state = stateFor(backend);
  let closed = false;
  let subscription: { close(): void } | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let delay = 1000;
  function reload() {
    if (closed) return;
    clearTimeout(retry);
    const epoch = state.epoch;
    void refresh(backend, state).then(() => { delay = 1000; }, () => {
      if (closed || epoch !== state.epoch) return;
      clearTimeout(retry);
      retry = setTimeout(reload, delay);
      delay = Math.min(delay * 2, 60_000);
    });
  }
  const reset = subscribePhoneCacheReset(() => {
    clearTimeout(retry);
    state.epoch++;
    state.current = state.pending = undefined;
    state.listeners.forEach(listener => listener({ models: [] }));
  });
  const epoch = state.epoch;
  void readReplica<ModelRegistry>("nexus.model_registry").then(cached => {
    if (cached && !closed && epoch === state.epoch && !state.current) publish(state, cached);
  }).catch(() => {});
  void lanes.subscribe("lens.nexus/models", reload, { onGap: reload }).then(sub => {
    if (closed) sub.close();
    else { subscription = sub; reload(); }
  }, reload);
  return () => {
    closed = true;
    clearTimeout(retry);
    state.epoch++;
    subscription?.close();
    reset();
    states.delete(backend);
  };
}
