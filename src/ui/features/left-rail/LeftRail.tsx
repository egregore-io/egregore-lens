// The left rail of Obsidian Deco. The Workspace is the person's own and stays; the second half belongs to the open window and
// changes with it; the pages at the foot choose the window and never move.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Lock, Plus, Search, Settings } from "lucide-react";
import { StampedIcon } from "@/ui/design/icons/StampedIcon";
import { FoldMotion } from "@/ui/features/projects/rail/FoldMotion";
import { PagesDrawer } from "./PagesDrawer";
import type { RailPage } from "./railPages";
import { useSlidingPlate } from "./useSlidingPlate";
import { WorkspaceHalf, type WorkspaceHalfProps } from "./WorkspaceHalf";
import "./left-rail.css";

export type WindowHalf = Readonly<{
  /** Another one: another half. */
  id: string;
  /** The name of the open window. */
  label: string;
  Icon: ComponentType<{ className?: string }>;
  content: ReactNode;
}>;

export type LeftRailProps = {
  folded: boolean;
  /** Folds the rail to one column, or opens it again. */
  toggle(): void;
  search(): void;
  newSession?: { active: boolean; open(): void };
  settings: { active: boolean; open(): void };
  /** Which window is open. Another window always brings its own half. */
  windowId: string;
  half: WindowHalf | null;
  pages: readonly RailPage[];
  workspace: Omit<WorkspaceHalfProps, "shown" | "folded">;
  limits: ReactNode;
};

export function LeftRail({ folded, toggle, search, newSession, settings, windowId, half, pages, workspace, limits }: LeftRailProps) {
  const rail = useRef<HTMLElement>(null);
  /** The window in which the Workspace was asked for. In every other one it steps back again. */
  const [stays, setStays] = useState<string | null>(null);
  if (stays !== null && stays !== windowId) setStays(null);
  const mine = folded || !half || stays === windowId;
  const again = useCallback(() => setStays(null), []);
  const latest = useRef(toggle);
  latest.current = toggle;
  const unfold = useCallback(() => latest.current(), []);

  return (
    <aside ref={rail} className="lens-rail-merged lens-lr" data-testid={folded ? "rail-spine" : "merged-rail"} data-folded={folded ? "" : undefined}>
      <div className="lens-lr-top">
        <button type="button" className="lens-rail-mark" title={folded ? "Expand rail (Ctrl+B)" : "Collapse to icons (Ctrl+B)"}
          aria-label={folded ? "Expand rail" : "Collapse rail"} onClick={toggle}><StampedIcon name="lens" /></button>
        <h2>Lens</h2>
        <button type="button" className="lens-lr-act lens-lr-search" title="Search (Ctrl+K)" aria-label="Search" onClick={search}><Search aria-hidden /></button>
      </div>
      {newSession ? (
        <button type="button" className="lens-lr-row lens-lr-new" title="New session" aria-current={newSession.active ? "page" : undefined} onClick={newSession.open}>
          <Plus aria-hidden /><span>New session</span>
        </button>
      ) : null}
      {folded ? null : (
        <div className="lens-lr-two" role="group" aria-label="What stands in the rail" data-tab={!mine || undefined} data-alone={!half || undefined}>
          <button type="button" aria-pressed={mine} title="Your own part. It stays the same in every window." onClick={() => setStays(windowId)}>
            <Lock aria-hidden /><span>Workspace</span>
          </button>
          <button type="button" aria-pressed={!mine} title="Belongs to the open window, and changes with it." tabIndex={half ? undefined : -1} aria-hidden={!half || undefined} onClick={again}>
            {half ? <><half.Icon aria-hidden /><span>{half.label}</span></> : null}
          </button>
        </div>
      )}
      <div className="lens-lr-deck">
        <Side shown={mine}><WorkspaceHalf {...workspace} shown={mine} folded={folded} /></Side>
        {half && !folded ? <Side shown={!mine}><OwnHalf key={half.id} shown={!mine}>{half.content}</OwnHalf></Side> : null}
      </div>
      <PagesDrawer pages={pages} folded={folded} unfold={unfold} again={again} />
      <div className="lens-lr-foot">
        {folded ? null : limits}
        <button type="button" className="lens-lr-row lens-lr-settings" title="Settings (Ctrl+,)" aria-label="Settings" aria-current={settings.active ? "page" : undefined}
          onClick={() => (settings.active ? again() : settings.open())}>
          <Settings aria-hidden /><span>Settings</span>
        </button>
      </div>
      <FoldMotion folded={folded} rail={rail} />
    </aside>
  );
}

/** Both halves stand in the same place. The one behind keeps everything, but neither the pointer nor the keyboard reaches it. */
function Side({ shown, children }: { shown: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (box.current) box.current.inert = !shown; }, [shown]);
  return <div ref={box} className="lens-lr-side" data-shown={shown || undefined}>{children}</div>;
}

function OwnHalf({ shown, children }: { shown: boolean; children: ReactNode }) {
  const roll = useRef<HTMLDivElement>(null);
  useSlidingPlate(roll);
  // What is open there comes into sight, once.
  useEffect(() => { roll.current?.querySelector('[aria-current="page"], [data-active="true"]')?.scrollIntoView?.({ block: "nearest" }); }, []);
  return <div className="lens-lr-roll" ref={roll} data-shown={shown || undefined} data-half="window">{children}</div>;
}
