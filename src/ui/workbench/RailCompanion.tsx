import {
  createContext,
  useContext,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

// Mounted per workbench, never shared across windows. Keep the companion in
// its owner's React tree so the original callbacks and providers still apply.
export const MainRailOwner = createContext<string | null>(null);
/** "lists": the page's own lists, such as its groups or its sections. Only a rail that has a half for the open window takes them. */
export type CompanionKind = "contents" | "files" | "lists";
type Entry = { kind: CompanionKind };
function createCompanions() {
  const byOwner = new Map<string, Entry>();
  const targets = new Map<string, HTMLElement>();
  const listeners = new Set<() => void>();
  function publish() {
    listeners.forEach((notify) => notify());
  }
  return {
    read: (id: string | null) => (id ? byOwner.get(id) : undefined),
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    target: (id: string | null) => (id ? targets.get(id) : undefined),
    mount(id: string, node: HTMLElement) {
      targets.set(id, node);
      publish();
      return () => {
        if (targets.get(id) === node) {
          targets.delete(id);
          publish();
        }
      };
    },
    attach(id: string, entry: Entry) {
      byOwner.set(id, entry);
      publish();
      return () => {
        if (byOwner.get(id) === entry) {
          byOwner.delete(id);
          publish();
        }
      };
    },
  };
}
const Companions = createContext<ReturnType<typeof createCompanions> | null>(
  null,
);
const noop = () => () => {};
export function RailCompanions({ children }: { children: ReactNode }) {
  const [store] = useState(createCompanions);
  return <Companions.Provider value={store}>{children}</Companions.Provider>;
}
export function useRailCompanion(id: string | null) {
  const store = useContext(Companions);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => store?.read(id),
    () => undefined,
  );
}
/** The rail shows what this page hands over, so the page does not draw it a second time. */
export function useCompanionStands() {
  const id = useContext(MainRailOwner);
  const store = useContext(Companions);
  return useSyncExternalStore(
    store?.subscribe ?? noop,
    () => Boolean(store?.target(id)),
    () => false,
  );
}
export function CompanionContent({
  kind,
  children,
}: {
  kind: CompanionKind;
  children: ReactNode;
}) {
  const id = useContext(MainRailOwner);
  const store = useContext(Companions);
  const target = useSyncExternalStore(
    store?.subscribe ?? noop,
    () => store?.target(id),
    () => undefined,
  );
  useLayoutEffect(() => {
    if (store && id) return store.attach(id, { kind });
  }, [store, id, kind]);
  return target ? createPortal(children, target) : null;
}
export function CompanionTarget({
  owner,
  kind,
}: {
  owner: string;
  kind: CompanionKind;
}) {
  const store = useContext(Companions);
  const [node, setNode] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (node && store) return store.mount(owner, node);
  }, [node, owner, store]);
  return <div ref={setNode} className="lens-ws-companion" data-kind={kind} />;
}
