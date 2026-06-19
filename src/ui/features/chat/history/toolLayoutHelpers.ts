import { isNonForkableRenderRoute } from "../rendering/chatRenderRegistry";
import type {
  MessageItem,
  ToolGroupItem,
  ToolLayoutKey,
  ToolLayoutState,
} from "./types";

export function emptyToolLayoutState(): ToolLayoutState {
  return {
    openGroups: new Set(),
    openCalls: new Set(),
    rawCalls: new Set(),
  };
}

export function updateToolLayoutSet(
  previous: ToolLayoutState,
  key: ToolLayoutKey,
  id: string,
  enabled: boolean,
): ToolLayoutState {
  const current = previous[key];
  if (current.has(id) === enabled) return previous;
  const nextSet = new Set(current);
  if (enabled) nextSet.add(id);
  else nextSet.delete(id);
  return {
    ...previous,
    [key]: nextSet,
  };
}

export function isToolGroupOpen(
  group: ToolGroupItem,
  toolLayout: ToolLayoutState,
): boolean {
  return toolLayout.openGroups.has(group.id);
}

export function toolOpenCallsForGroup(
  _group: ToolGroupItem,
  toolLayout: ToolLayoutState,
): ReadonlySet<string> {
  return toolLayout.openCalls;
}

export function isNonForkableOverseerContext(item: MessageItem): boolean {
  return isNonForkableRenderRoute(item);
}
