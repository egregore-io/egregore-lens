import { useRef, useState } from "react";
import { ArrowDown, ArrowUp, GripVertical, Plus, RotateCcw, X } from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import type { ComponentType } from "react";
type DockItem = { id:string; label:string; Icon:ComponentType<{className?:string}> };

type Props = {
  collection: "tabs" | "sections" | "tools";
  available: DockItem[];
  visible: DockItem[];
  limit: number;
  save: (ids?: string[]) => void;
  close: () => void;
};

export function DockEditor({ collection, available, visible, limit, save, close }: Props) {
  const dragId = useRef<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const isTabs = collection === "tabs";
  const ids = visible.map(item => item.id);
  const hidden = available.filter(item => !ids.includes(item.id));
  const move = (from: number, to: number) => {
    if (from < 0 || from === to || to < 0 || to >= ids.length) return;
    const next = [...ids];
    next.splice(to, 0, ...next.splice(from, 1));
    save(next);
  };
  function clearDrag() {
    dragId.current = null;
    setOver(null);
  }

  return (
    <>
      <div className="lens-dock-heading">
        <h2>{isTabs ? "Customize tabs" : collection === "tools" ? "Edit tools" : "Edit workspace"}</h2>
        <IconButton size="icon-sm" variant="ghost" aria-label="Close" onClick={close}>
          <X aria-hidden />
        </IconButton>
      </div>
      {isTabs && (
        <>
          <p>The first {limit} tabs stay in the bar. Find the rest under More.</p>
          <hr />
        </>
      )}
      {visible.map(({ id, label, Icon }, index) => (
        <div key={id}>
          {isTabs && index === limit && <h3>More</h3>}
          <div className="lens-dock-order" data-over={id === over || undefined}
            draggable
            onDragStart={event => {
              dragId.current = id;
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("application/x-lens-rail-item", id);
            }}
            onDragOver={event => {
              if (dragId.current === null) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setOver(id);
            }}
            onDrop={event => {
              if (dragId.current === null) return;
              event.preventDefault();
              move(ids.indexOf(dragId.current), index);
              clearDrag();
            }}
            onDragEnd={clearDrag}
          >
            <GripVertical aria-hidden className="lens-dock-grip" />
            <Icon aria-hidden />
            <span title={label}>{label}</span>
            <IconButton size="icon-sm" variant="ghost" aria-label={`Move up · ${label}`}
              title="Move up" disabled={index === 0} onClick={() => move(index, index - 1)}>
              <ArrowUp aria-hidden />
            </IconButton>
            <IconButton size="icon-sm" variant="ghost" aria-label={`Move down · ${label}`}
              title="Move down" disabled={index === ids.length - 1} onClick={() => move(index, index + 1)}>
              <ArrowDown aria-hidden />
            </IconButton>
            <IconButton size="icon-sm" variant="ghost" aria-label={`Hide ${label}`}
              title={isTabs && id === "workspace" ? "Workspace stays available" : "Hide"}
              disabled={isTabs && id === "workspace"}
              onClick={() => save(ids.filter(key => key !== id))}>
              <X aria-hidden />
            </IconButton>
          </div>
        </div>
      ))}
      {hidden.length > 0 && <h3>Available</h3>}
      {hidden.map(({ id, label, Icon }) => (
        <Button key={id} variant="ghost" className="lens-dock-action" aria-label={`Add ${label}`}
          onClick={() => save([...ids, id])}>
          <Icon aria-hidden />
          <span>{label}</span>
          <Plus aria-hidden />
        </Button>
      ))}
      <hr />
      <Button variant="ghost" className="lens-dock-action" onClick={() => save()}>
        <RotateCcw aria-hidden />
        <span>Restore defaults</span>
      </Button>
      <Button className="lens-dock-done" onClick={close}>Done</Button>
    </>
  );
}
