// The left rail of Obsidian Deco. The Workspace is the person's own and stays; the window's own
// tabs sit beside Workspace behind a divider and change with the open or whole-screen window;
// the pages at the foot choose the window and never move.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Home, Lock, Plus, Search, Settings } from "lucide-react";
import { StampedIcon } from "@/ui/design/icons/StampedIcon";
import { FoldMotion } from "@/ui/features/projects/rail/FoldMotion";
import {
  MAX_WHOLE_SCREEN_LEFT_TABS,
  useLeftRevealRequest,
  useWholeScreenSlotsStore,
} from "@/ui/workbench/wholeScreen/surfaceSlots";
import { PagesDrawer } from "./PagesDrawer";
import type { RailPage } from "./railPages";
import { useListGlide } from "./useListGlide";
import { useSlidingPlate } from "./useSlidingPlate";
import { WorkspaceHalf, type WorkspaceHalfProps } from "./WorkspaceHalf";
import "./left-rail.css";

export type WindowHalf = Readonly<{
  /** Unique id for this rail tab (another window or tab: another id). */
  id: string;
  /** Visible label of the tab; truncates with ellipsis in narrow rails. */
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
  /** Bare surface id owning WholeScreenSlots (distinct from composite `windowId` used for tab choice). */
  slotOwnerId?: string | null;
  /** Which window owns the rail now. Another window brings its own tabs. */
  windowId: string;
  /** Single-tab shorthand (backward compatible). */
  half?: WindowHalf | null;
  /** Up to four own tabs beside Workspace (e.g. Mock-ups, Files + Outline, or four plugin tabs). */
  halves?: readonly WindowHalf[];
  /** True when the rail owner is taking the whole screen. */
  wholeScreen?: boolean;
  pages: readonly RailPage[];
  workspace: Omit<WorkspaceHalfProps, "shown" | "folded">;
  limits: ReactNode;
};

export function LeftRail({
  folded,
  toggle,
  search,
  newSession,
  settings,
  slotOwnerId,
  windowId,
  half = null,
  halves: givenHalves,
  wholeScreen = false,
  pages,
  workspace,
  limits,
}: LeftRailProps) {
  const rail = useRef<HTMLElement>(null);
  const ownTabs: readonly WindowHalf[] =
    givenHalves && givenHalves.length > 0
      ? givenHalves.slice(0, MAX_WHOLE_SCREEN_LEFT_TABS)
      : half
        ? [half]
        : [];

  // Selection within the current windowId: "ws" for Workspace, or a tab id, or null (default to first own tab).
  const [choice, setChoice] = useState<{ windowId: string; tab: string | null }>(
    { windowId, tab: null },
  );
  // Snapshot of the tab selection before entering whole-screen, restored on exit.
  const preWholeChoiceRef = useRef<{ windowId: string; tab: string | null } | null>(null);
  const wasWholeRef = useRef(wholeScreen);

  useLayoutEffect(() => {
    const wasWhole = wasWholeRef.current;
    wasWholeRef.current = wholeScreen;
    if (!wasWhole && wholeScreen) {
      preWholeChoiceRef.current = choice;
      setChoice({ windowId, tab: null });
    } else if (wasWhole && !wholeScreen) {
      const saved = preWholeChoiceRef.current;
      preWholeChoiceRef.current = null;
      if (saved) {
        setChoice(saved);
      } else {
        setChoice({ windowId, tab: null });
      }
    }
  }, [wholeScreen, windowId]);

  const effectiveChoice = choice.windowId === windowId ? choice.tab : null;
  const activeOwnTab = (() => {
    if (ownTabs.length === 0) return null;
    if (effectiveChoice === "ws") return null;
    if (effectiveChoice) {
      const match = ownTabs.find((tab) => tab.id === effectiveChoice);
      if (match) return match;
    }
    return ownTabs[0] ?? null;
  })();
  const mine = activeOwnTab === null;
  const activeOwnIndex = activeOwnTab
    ? ownTabs.findIndex((tab) => tab.id === activeOwnTab.id)
    : -1;

  const selectWorkspace = useCallback(() => {
    setChoice({ windowId, tab: "ws" });
  }, [windowId]);

  const selectOwn = useCallback(
    (tabId?: string) => {
      setChoice({ windowId, tab: tabId ?? ownTabs[0]?.id ?? null });
    },
    [windowId, ownTabs],
  );

  const again = useCallback(() => selectOwn(), [selectOwn]);
  const latest = useRef(toggle);
  latest.current = toggle;
  const unfold = useCallback(() => latest.current(), []);

  const slotsStore = useWholeScreenSlotsStore();
  const leftReveal = useLeftRevealRequest();
  const handledRevealNonceRef = useRef(0);
  const slotOwner = slotOwnerId !== undefined ? slotOwnerId : windowId;

  // Register this rail host and report its active own tab (when unfolded) so surfaces
  // can tell when their left tab is visible and non-inert.
  useLayoutEffect(() => {
    if (!slotsStore || !slotOwner) return undefined;
    return slotsStore.registerLeftRailHost(slotOwner);
  }, [slotsStore, slotOwner]);

  useLayoutEffect(() => {
    if (!slotsStore || !slotOwner) return undefined;
    if (folded || !activeOwnTab) {
      slotsStore.setActiveLeftTab(slotOwner, null);
      return undefined;
    }
    const prefix = `${slotOwner}/`;
    const tabId = activeOwnTab.id.startsWith(prefix)
      ? activeOwnTab.id.slice(prefix.length)
      : activeOwnTab.id;
    slotsStore.setActiveLeftTab(slotOwner, tabId);
    return () => {
      slotsStore.setActiveLeftTab(slotOwner, null);
    };
  }, [slotsStore, slotOwner, folded, activeOwnTab]);

  // Honor explicit reveal requests from the active surface (e.g. Ctrl/Cmd+F while on
  // Files, Workspace, or a folded rail).
  useLayoutEffect(() => {
    if (!leftReveal || leftReveal.nonce === handledRevealNonceRef.current) return;
    if (!slotOwner || leftReveal.owner !== slotOwner) return;
    const expectedId = `${leftReveal.owner}/${leftReveal.tabId}`;
    const matched = ownTabs.find(
      (tab) => tab.id === expectedId || tab.id === leftReveal.tabId,
    );
    if (!matched) return;
    handledRevealNonceRef.current = leftReveal.nonce;
    setChoice({ windowId, tab: matched.id });
    if (folded) unfold();
  }, [leftReveal, slotOwner, windowId, ownTabs, folded, unfold]);

  const showTwoShape = ownTabs.length > 1 || wholeScreen;
  const compactOwnTabs = ownTabs.length > 2;

  return (
    <aside
      ref={rail}
      className="lens-rail-merged lens-lr"
      data-testid={folded ? "rail-spine" : "merged-rail"}
      data-folded={folded ? "" : undefined}
      data-whole-screen={wholeScreen ? "true" : undefined}
      data-settings={settings.active || undefined}
    >
      <div className="lens-lr-top">
        <button
          type="button"
          className="lens-rail-mark"
          title={folded ? "Expand rail (Ctrl+B)" : "Collapse to icons (Ctrl+B)"}
          aria-label={folded ? "Expand rail" : "Collapse rail"}
          onClick={toggle}
        >
          <StampedIcon name="lens" />
        </button>
        <h2>Lens</h2>
        <button
          type="button"
          className="lens-lr-act lens-lr-search"
          title="Search (Ctrl+K)"
          aria-label="Search"
          onClick={search}
        >
          <Search aria-hidden />
        </button>
      </div>
      {newSession ? (
        <button
          type="button"
          className="lens-lr-row lens-lr-new"
          title="New session"
          aria-current={newSession.active ? "page" : undefined}
          onClick={newSession.open}
        >
          <Plus aria-hidden />
          <span>New session</span>
        </button>
      ) : null}
      {folded ? (
        ownTabs.length > 0 ? (
          <div className="lens-lr-stack" role="group" aria-label="What stands in the rail">
            <button
              type="button"
              className="lens-lr-stack-btn"
              aria-pressed={mine}
              title="Workspace"
              aria-label="Workspace"
              onClick={() => {
                selectWorkspace();
                unfold();
              }}
            >
              <Home aria-hidden />
            </button>
            <hr aria-hidden="true" />
            {ownTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className="lens-lr-stack-btn"
                aria-pressed={activeOwnTab?.id === tab.id}
                title={tab.label}
                aria-label={tab.label}
                onClick={() => {
                  selectOwn(tab.id);
                  unfold();
                }}
              >
                <tab.Icon aria-hidden />
              </button>
            ))}
          </div>
        ) : null
      ) : showTwoShape && ownTabs.length > 0 ? (
        <div
          className="lens-lr-where"
          role="group"
          aria-label="What stands in the rail"
        >
          <button
            type="button"
            className="lens-lr-home"
            aria-pressed={mine}
            title="Workspace: your chats, channels and projects"
            aria-label="Workspace"
            onClick={selectWorkspace}
          >
            <Home aria-hidden />
          </button>
          <hr aria-hidden="true" />
          <div
            className="lens-lr-own"
            style={
              {
                "--lr-n": ownTabs.length,
                "--lr-at": Math.max(activeOwnIndex, 0),
              } as CSSProperties
            }
            data-compact={compactOwnTabs ? "true" : undefined}
            data-several={ownTabs.length > 1 ? "" : undefined}
            data-none={activeOwnIndex < 0 ? "true" : undefined}
          >
            <i aria-hidden="true" />
            {ownTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                aria-pressed={activeOwnTab?.id === tab.id}
                aria-label={tab.label}
                title={tab.label}
                data-rail-own-tab={tab.id}
                onClick={() => selectOwn(tab.id)}
              >
                <tab.Icon aria-hidden />
                <span>{tab.label}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div
          className="lens-lr-two"
          role="group"
          aria-label="What stands in the rail"
          data-tab={!mine || undefined}
          data-alone={ownTabs.length === 0 || undefined}
        >
          <button
            type="button"
            aria-pressed={mine}
            title="Your own part. It stays the same in every window."
            onClick={selectWorkspace}
          >
            <Lock aria-hidden />
            <span>Workspace</span>
          </button>
          <button
            type="button"
            aria-pressed={!mine}
            title="Belongs to the open window, and changes with it."
            tabIndex={ownTabs[0] ? undefined : -1}
            aria-hidden={ownTabs.length === 0 || undefined}
            onClick={again}
          >
            {ownTabs[0] ? (() => {
              const firstOwn = ownTabs[0];
              return (
                <>
                  <firstOwn.Icon aria-hidden />
                  <span>{firstOwn.label}</span>
                </>
              );
            })() : null}
          </button>
        </div>
      )}
      <div className="lens-lr-deck">
        <Side shown={mine}>
          <WorkspaceHalf {...workspace} shown={mine} folded={folded} />
        </Side>
        {!folded
          ? ownTabs.map((tab) => {
              const shown = activeOwnTab?.id === tab.id;
              return (
                <Side key={tab.id} shown={shown}>
                  <OwnHalf id={tab.id} shown={shown}>{tab.content}</OwnHalf>
                </Side>
              );
            })
          : null}
      </div>
      <PagesDrawer pages={pages} folded={folded} unfold={unfold} again={again} />
      <div className="lens-lr-foot">
        {folded ? null : limits}
        <button
          type="button"
          className="lens-lr-row lens-lr-settings"
          title="Settings (Ctrl+,)"
          aria-label="Settings"
          aria-current={settings.active ? "page" : undefined}
          onClick={() => (settings.active ? again() : settings.open())}
        >
          <Settings aria-hidden />
          <span>Settings</span>
        </button>
      </div>
      <FoldMotion folded={folded} rail={rail} />
    </aside>
  );
}

/** Both halves stand in the same place. The one behind keeps everything, but neither the pointer nor the keyboard reaches it. */
function Side({ shown, children }: { shown: boolean; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (box.current) box.current.inert = !shown;
  }, [shown]);
  return (
    <div ref={box} className="lens-lr-side" data-shown={shown || undefined}>
      {children}
    </div>
  );
}

function OwnHalf({ id, shown, children }: { id: string; shown: boolean; children: ReactNode }) {
  const roll = useRef<HTMLDivElement>(null);
  useSlidingPlate(roll);
  useListGlide(roll, shown);
  // What is open there comes into sight, once.
  useEffect(() => {
    roll.current
      ?.querySelector('[aria-current="page"], [data-active="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, []);
  return (
    <div
      className="lens-lr-roll"
      ref={roll}
      data-shown={shown || undefined}
      data-half="window"
      data-tab={id}
    >
      {children}
    </div>
  );
}
