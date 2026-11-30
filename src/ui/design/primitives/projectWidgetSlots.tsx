import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** Presentation seats in an Overview widget. PM writes stay inside the host's menu items. */
export type ProjectWidgetManager = {
  linkId: string | null;
  menuItems: ReadonlyMap<string, ReactNode>;
  status: ReactNode;
  /** Compact home rail rows omit per-row overflow (`...` Unlink) buttons. */
  compactRows?: boolean;
};

export const ProjectWidgetManagerContext = createContext<ProjectWidgetManager | null>(null);
export const ProjectWidgetHeaderContext = createContext<HTMLElement | null | undefined>(undefined);

function HeaderAction({ children }: { children: ReactNode }) {
  const target = useContext(ProjectWidgetHeaderContext);
  if (target === undefined) return <>{children}</>;
  return target ? createPortal(children, target) : null;
}

export function useProjectWidgetSlots() {
  return { HeaderAction, projectManager: useContext(ProjectWidgetManagerContext) };
}
