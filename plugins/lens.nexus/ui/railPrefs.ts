// One live copy of the rail's agent filter and remote-agent choices per
// plugin storage, so the rail and the Filter agents page read and write the
// same state and see each other's changes at once (T-1522).
import { useCallback, useSyncExternalStore } from "react";
import type { PluginStorage } from "./plugin-api";
import {
  DEFAULT_AGENT_RAIL_FILTER,
  type AgentRailFilter,
} from "./model";
import {
  REMOTE_RAIL_KEY,
  readRemoteRailPrefs,
  type RemoteRailPrefs,
} from "./railRemoteGroups";

export const FILTER_KEY = "rail.agentFilter";

type Entry = {
  filter: AgentRailFilter;
  remote: RemoteRailPrefs;
  listeners: Set<() => void>;
};

const entries = new WeakMap<PluginStorage, Entry>();

function entryFor(storage: PluginStorage): Entry {
  let entry = entries.get(storage);
  if (!entry) {
    entry = {
      filter: {
        ...DEFAULT_AGENT_RAIL_FILTER,
        ...storage.get<Partial<AgentRailFilter>>(FILTER_KEY, {}),
      },
      remote: readRemoteRailPrefs(storage.get<unknown>(REMOTE_RAIL_KEY, null)),
      listeners: new Set(),
    };
    entries.set(storage, entry);
  }
  return entry;
}

function notify(entry: Entry) {
  for (const listener of entry.listeners) listener();
}

export function useAgentRailFilter(storage: PluginStorage) {
  const entry = entryFor(storage);
  const subscribe = useCallback(
    (listener: () => void) => {
      entry.listeners.add(listener);
      return () => entry.listeners.delete(listener);
    },
    [entry],
  );
  const filter = useSyncExternalStore(subscribe, () => entry.filter, () => entry.filter);
  const update = useCallback(
    (patch: Partial<AgentRailFilter>) => {
      entry.filter = { ...entry.filter, ...patch };
      void storage.set(FILTER_KEY, entry.filter);
      notify(entry);
    },
    [entry, storage],
  );
  return [filter, update] as const;
}

export function useRemoteRailPrefs(storage: PluginStorage) {
  const entry = entryFor(storage);
  const subscribe = useCallback(
    (listener: () => void) => {
      entry.listeners.add(listener);
      return () => entry.listeners.delete(listener);
    },
    [entry],
  );
  const prefs = useSyncExternalStore(subscribe, () => entry.remote, () => entry.remote);
  const update = useCallback(
    (change: (prev: RemoteRailPrefs) => RemoteRailPrefs) => {
      entry.remote = change(entry.remote);
      void storage.set(REMOTE_RAIL_KEY, entry.remote);
      notify(entry);
    },
    [entry, storage],
  );
  return [prefs, update] as const;
}
