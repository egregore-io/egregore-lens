import { provenViewerKey } from "./runtime";

/**
 * Whose view of a chat a still shows. Everything that may change what somebody is allowed to see is part
 * of it. Null when one of these is not proven: then no still is taken and none is shown.
 */
export function chatStillView(view: {
  viewer: string | null | undefined;
  gateway: string | null | undefined;
  mode: string;
  /** The life of the agent whose session this is. */
  lane: string | null | undefined;
  viewAs: string | undefined;
  clearVersion: number;
  withheld: boolean;
}): string | null {
  const viewer = provenViewerKey(view.viewer);
  if (view.withheld || viewer === null || !view.gateway || (view.mode === "session" && !view.lane)) return null;
  return JSON.stringify([viewer, view.gateway, view.mode, view.lane ?? null, view.viewAs ?? null, view.clearVersion]);
}
