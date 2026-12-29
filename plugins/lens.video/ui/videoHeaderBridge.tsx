import { useSyncExternalStore } from "react";
import { RotateCcw } from "lucide-react";
import type {
  SurfaceHeaderControls,
  SurfaceHeaderDescriptor,
  SurfaceHeaderFactory,
} from "@lens/plugin";

export type VideoBarState = {
  wholeScreen: boolean;
  filmName: string;
  hasFilm: boolean;
  canUndo: boolean;
  undoLabel: string;
  exportOpen: boolean;
  onUndo: () => void;
  onToggleExport: () => void;
};

type Entry = {
  ownerToken: symbol;
  state: VideoBarState;
  descriptor: SurfaceHeaderDescriptor;
};

const EMPTY_DESCRIPTOR: SurfaceHeaderDescriptor = Object.freeze({ title: "Video" });
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();

function notify() {
  for (const fn of listeners) fn();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishVideoBarState(
  paneId: string,
  state: VideoBarState,
  ownerToken: symbol,
) {
  const key = paneId.trim();
  if (!key) return;
  const title = state.hasFilm && state.filmName.trim() ? state.filmName.trim() : "Video";
  const prev = entries.get(key);
  const descriptor: SurfaceHeaderDescriptor =
    prev?.descriptor.title === title ? prev.descriptor : Object.freeze({ title });
  entries.set(key, { ownerToken, state, descriptor });
  notify();
}

export function clearVideoBarState(paneId: string, ownerToken: symbol) {
  const key = paneId.trim();
  if (!key) return;
  if (entries.get(key)?.ownerToken !== ownerToken) return;
  if (entries.delete(key)) notify();
}

export function createVideoHeaderFactory(): SurfaceHeaderFactory {
  return (instance) => {
    const key = instance.surfaceInstanceId.trim();
    return {
      getSnapshot() {
        return key ? entries.get(key)?.descriptor ?? EMPTY_DESCRIPTOR : EMPTY_DESCRIPTOR;
      },
      subscribe,
    };
  };
}

export const VideoBarTools: SurfaceHeaderControls = function VideoBarTools({ pane, paneId }) {
  const key = (paneId || pane?.id || "").trim();
  const state = useSyncExternalStore(
    subscribe,
    () => (key ? entries.get(key)?.state ?? null : null),
    () => null,
  );

  if (!state?.wholeScreen || !state.hasFilm) return null;

  return (
    <span className="lv-ws-bar-tools">
      <button
        type="button"
        className="lv-tool"
        aria-label={state.undoLabel}
        title={state.undoLabel}
        disabled={!state.canUndo}
        onClick={state.onUndo}
      >
        <RotateCcw size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="lv-key lv-key-main"
        data-act="export"
        aria-expanded={state.exportOpen}
        onClick={state.onToggleExport}
      >
        Export
      </button>
    </span>
  );
};
