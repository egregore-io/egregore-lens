import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { Square, ChevronRight } from "lucide-react";
import { IconButton } from "@/ui/design/primitives";

// ChatDock — extensible slot above the composer textarea. Anything
// (built-in surfaces, plugins, automations) can register a row by calling
// `registerChatDock({ id, Render })`. Rows render in `priority` order
// (lower first); each row gets standard chrome (stop button + chevron)
// via the <ChatDockRow> helper. The dock collapses to nothing when no
// row produces output, so the composer flows up to its bare shape.

export interface ChatDockEntryProps {
  /** Hide this row. The host won't unregister, just stops rendering. */
  dismiss: () => void;
}

export interface ChatDockEntry {
  id: string;
  /** Lower runs first. Built-ins are 100/200/…; plugins should pick > 1000. */
  priority: number;
  Render: ComponentType<ChatDockEntryProps>;
}

// Registry. Tiny pub/sub so registrations after first render still appear.
const entries = new Map<string, ChatDockEntry>();
const listeners = new Set<() => void>();

export function registerChatDock(entry: ChatDockEntry): () => void {
  entries.set(entry.id, entry);
  notify();
  return () => {
    entries.delete(entry.id);
    notify();
  };
}

function notify() {
  for (const fn of listeners) fn();
}

function useDockEntries(): ChatDockEntry[] {
  const [, setTick] = useState(0);
  useEffect(() => {
    const fn = () => setTick((t) => t + 1);
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }, []);
  return Array.from(entries.values()).sort((a, b) => a.priority - b.priority);
}

const DismissContext = createContext<{
  dismissed: Set<string>;
  dismiss: (id: string) => void;
} | null>(null);

export function ChatDock() {
  const allEntries = useDockEntries();
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const dismiss = (id: string) =>
    setDismissed((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });

  const visible = allEntries.filter((e) => !dismissed.has(e.id));
  if (visible.length === 0) return null;

  // CSS :empty hides the wrapper when every entry's Render returns null
  // (e.g. no diff yet, no background agents). Saves us from threading a
  // liveness signal back up the tree just to drop one border.
  return (
    <DismissContext.Provider value={{ dismissed, dismiss }}>
      <div className="flex flex-col gap-1 border-b border-border px-2 pt-2 pb-1 empty:hidden">
        {visible.map((entry) => (
          <DockEntrySlot key={entry.id} entry={entry} />
        ))}
      </div>
    </DismissContext.Provider>
  );
}

function DockEntrySlot({ entry }: { entry: ChatDockEntry }) {
  const ctx = useContext(DismissContext)!;
  return <entry.Render dismiss={() => ctx.dismiss(entry.id)} />;
}

// Standard row chrome: icon + label area + stop + chevron. Most dock
// contributors render through this so dismiss/open behave consistently.
export function ChatDockRow({
  icon,
  children,
  onOpen,
  onDismiss,
}: {
  icon: ReactNode;
  children: ReactNode;
  onOpen?: () => void;
  onDismiss: () => void;
}) {
  return (
    <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-xs">
      <span className="flex items-center text-muted-foreground">{icon}</span>
      <span className="flex flex-1 items-center gap-2">{children}</span>
      <IconButton
        type="button"
        title="Stop"
        variant="ghost"
        size="icon-xs"
        onClick={onDismiss}
        className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <Square className="size-3" />
      </IconButton>
      <IconButton
        type="button"
        title="Open"
        variant="ghost"
        size="icon-xs"
        onClick={onOpen}
        disabled={!onOpen}
        className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
      >
        <ChevronRight className="size-3.5" />
      </IconButton>
    </div>
  );
}
