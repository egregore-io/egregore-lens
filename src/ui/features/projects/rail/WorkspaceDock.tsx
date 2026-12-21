import { useRef, useState, type KeyboardEvent } from "react";
import { Check, Ellipsis, Settings, SlidersHorizontal, X } from "lucide-react";
import {
  Button, IconButton, Popover, PopoverAnchor, PopoverContent, PopoverTrigger,
} from "@/ui/design/primitives";
import { useWidthFoldLevel } from "@/ui/workbench/frame/widthFoldLevel";
import { WorkspaceDockEditor } from "./WorkspaceDockEditor";
import { useDockPreferences, type Collection, type DockItem } from "./WorkspaceDockPreferences";
import "./WorkspaceDock.css";

export type { DockItem } from "./WorkspaceDockPreferences";

function dockLimit(width: number) {
  return width > 0 && width < 302 ? 3 : 4;
}

export function useWorkspaceDock(items: DockItem[], sections: DockItem[]) {
  const prefs = useDockPreferences(items, sections);
  const [editing, setEditing] = useState<Collection | null>(null);
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null);
  const limit = useWidthFoldLevel(anchor, dockLimit) || 4;
  const previousFocus = useRef<HTMLElement | null>(null);
  function open(key: Collection) {
    const target = document.activeElement;
    previousFocus.current = target instanceof HTMLElement ? target : null;
    setEditing(key);
  }
  const close = () => setEditing(null);

  return {
    ...prefs.visible,
    availableSections: prefs.available.sections,
    saveSections: (ids?: string[]) => prefs.save("sections", ids),
    editSections: () => open("sections"),
    editTabs: () => open("tabs"),
    dialogs: (
      <Popover open={!!editing} onOpenChange={value => { if (!value) close(); }}>
        <PopoverAnchor aria-hidden className="lens-dock-anchor" ref={setAnchor} />
        {editing && (
          <PopoverContent
            aria-label={editing === "tabs" ? "Customize tabs" : "Edit workspace"}
            className="lens-dock-menu"
            side="top"
            sideOffset={12}
            collisionPadding={10}
            onCloseAutoFocus={event => {
              event.preventDefault();
              previousFocus.current?.focus({ preventScroll: true });
            }}
          >
            <WorkspaceDockEditor
              collection={editing}
              available={prefs.available[editing]}
              visible={prefs.visible[editing]}
              limit={limit}
              save={ids => prefs.save(editing, ids)}
              close={close}
            />
          </PopoverContent>
        )}
      </Popover>
    ),
  };
}

type DockProps = {
  tabs: DockItem[];
  activeId: string;
  onSelect: (id: string) => void;
  onCustomize: () => void;
  onSettings?: () => void;
  preference?: React.ReactNode;
};

function moveFocus(event: KeyboardEvent<HTMLElement>) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
  const index = buttons.findIndex(button => button === event.target);
  if (index === -1) return;
  event.preventDefault();
  event.stopPropagation();
  const delta = event.key === "ArrowLeft" ? -1 : 1;
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
    : (index + delta + buttons.length) % buttons.length;
  buttons[next].focus();
}

export function WorkspaceDock({ tabs, activeId, onSelect, onCustomize, onSettings, preference }: DockProps) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const limit = useWidthFoldLevel(element, dockLimit) || 4;
  const overflow = tabs.slice(limit);
  const selected = overflow.find(tab => tab.id === activeId);
  const MoreIcon = selected?.Icon ?? Ellipsis;
  const moreLabel = selected ? `More tabs · ${selected.label}` : "More tabs";

  return (
    <div className="lens-workspace-dock" ref={setElement}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div role="toolbar" aria-label="Rail tabs" className="lens-dock-bar" onKeyDown={moveFocus}>
            {tabs.slice(0, limit).map(({ id, Icon, label, unread }) => (
              <IconButton key={id} variant="ghost" size="icon" className="lens-dock-tab"
                aria-pressed={id === activeId} title={label} aria-label={label}
                data-unread={unread && id !== activeId || undefined}
                onClick={() => onSelect(id)}>
                <Icon aria-hidden />
              </IconButton>
            ))}
            <PopoverTrigger asChild>
              <IconButton variant="ghost" size="icon" className="lens-dock-tab" ref={more}
                aria-label={moreLabel} title={moreLabel} aria-pressed={!!selected}
                data-overflow={!!selected || undefined}
                data-unread={!selected && overflow.some(tab => tab.unread) || undefined}>
                <MoreIcon aria-hidden />
              </IconButton>
            </PopoverTrigger>
          </div>
        </PopoverAnchor>
        <PopoverContent side="top" sideOffset={6} collisionPadding={10}
          aria-label="More tabs" className="lens-dock-menu lens-dock-more">
          <div className="lens-dock-heading">
            <h2>More tabs</h2>
            <IconButton size="icon-sm" variant="ghost" aria-label="Close" onClick={() => setOpen(false)}>
              <X aria-hidden />
            </IconButton>
          </div>
          {overflow.map(({ id, Icon, label }) => (
            <Button key={id} variant="ghost" className="lens-dock-action"
              aria-pressed={id === activeId} onClick={() => { setOpen(false); onSelect(id); }}>
              <Icon aria-hidden />
              <span>{label}</span>
              {id === activeId && <Check aria-hidden />}
            </Button>
          ))}
          {overflow.length > 0 && <hr />}
          {preference}
          <Button variant="ghost" className="lens-dock-action" onClick={() => {
            setOpen(false);
            more.current?.focus({ preventScroll: true });
            onCustomize();
          }}>
            <SlidersHorizontal aria-hidden />
            <span>Customize tabs</span>
          </Button>
          {onSettings && (
            <Button variant="ghost" className="lens-dock-action" onClick={() => {
              setOpen(false);
              onSettings();
            }}>
              <Settings aria-hidden />
              <span>Settings</span>
            </Button>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
}
