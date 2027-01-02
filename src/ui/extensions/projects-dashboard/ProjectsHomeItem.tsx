import { useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ExtensionSurfaceRenderProps } from "@/ports";
import { Button } from "@/ui/design/primitives";
import { useNavigation } from "@/ui/extensions/host";
import { PROJECTS_CENTER_TITLE, projectsDashboardViewRef } from "./projectsDashboardNavigation";
import "./ProjectsHome.css";

type Seat = { homePaneId: string; itemKey: string; paneId: string; node: HTMLDivElement };
let seats: readonly Seat[] = [];
const listeners = new Set<() => void>();
function publish(next: readonly Seat[]) {
  seats = next;
  listeners.forEach(listener => listener());
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const snapshot = () => seats;

/** Keep the same action and Undo owner when its controls are shown in the inspector. */
export function ProjectsHomeItemPortal({ homePaneId, renderItem }: {
  homePaneId: string;
  renderItem(key: string): ReactNode;
}) {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
    .filter(seat => seat.homePaneId === homePaneId)
    .map(seat => createPortal(renderItem(seat.itemKey), seat.node, seat.paneId));
}

export function ProjectsHomeItemSurface({ pane, contract }: ExtensionSurfaceRenderProps) {
  const params = contract.params ?? pane.params;
  const navigation = useNavigation();
  const node = useRef<HTMLDivElement>(null);
  const homePaneId = params?.homePaneId;
  const itemKey = params?.itemKey;
  useLayoutEffect(() => {
    if (!node.current || typeof homePaneId !== "string" || typeof itemKey !== "string") return;
    const seat = { homePaneId, itemKey, paneId: pane.id, node: node.current };
    publish([...seats, seat]);
    return () => publish(seats.filter(entry => entry !== seat));
  }, [homePaneId, itemKey, pane.id]);

  return <div className="lens-projects-home-inspector">
    <div ref={node} className="lens-projects-home-item-seat" />
    <Button className="lens-projects-home-item-open" size="sm" variant="ghost" onClick={() => navigation.to(projectsDashboardViewRef(null))}>
      Open {PROJECTS_CENTER_TITLE}
    </Button>
  </div>;
}
