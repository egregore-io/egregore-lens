import { useLayoutEffect, useRef } from "react";
import { Minimize2, PanelRight, X } from "lucide-react";
import { beginMovement } from "@/ui/workbench/routing/panelDragSignals";
import {
  useSurfaceRightState,
  useSurfaceRightTabs,
  useWholeScreenSlotsStore,
  WholeScreenRightTarget,
} from "./surfaceSlots";
import "./wholeScreen.css";

const DRAWER_ENTER_MS = 220;
const DRAWER_EASING = "cubic-bezier(0.16, 1, 0.3, 1)";

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Bar toggle button for opening/closing a whole-screen surface's workbench right
 * drawer. Renders null when the surface has no right tabs and no docked chat.
 */
export function WholeScreenRightToggle({ owner }: { owner: string }) {
  const store = useWholeScreenSlotsStore();
  const tabs = useSurfaceRightTabs(owner);
  const state = useSurfaceRightState(owner);
  if (!store || (tabs.length === 0 && !state.dockedChat)) return null;
  const badgeTotal = tabs.reduce((sum, tab) => {
    const n = typeof tab.badge === "number" ? tab.badge : 0;
    return sum + (n > 0 ? n : 0);
  }, 0);
  const showBadge = !state.open && badgeTotal > 0;
  return (
    <button
      type="button"
      className="lens-ws-right-toggle"
      aria-pressed={state.open}
      aria-label={showBadge ? `Right side of this window (${badgeTotal})` : "Right side of this window"}
      title="Right side of this window"
      data-whole-screen-right-toggle=""
      data-has-badge={showBadge ? "true" : undefined}
      onClick={() => store.toggleRightDrawer(owner)}
    >
      <PanelRight aria-hidden="true" />
      {showBadge ? <span className="lens-ws-right-toggle-badge">{badgeTotal}</span> : null}
    </button>
  );
}

/**
 * The ONE workbench-owned right drawer for any whole-screen surface.
 * Hosts up to three surface-declared tool tabs, plus an optional docked chat
 * behind a divider. Never renders unless the owner is expanded and opened.
 */
export function WholeScreenRightDrawer({ owner }: { owner: string }) {
  const store = useWholeScreenSlotsStore();
  const tabs = useSurfaceRightTabs(owner);
  const state = useSurfaceRightState(owner);
  const asideRef = useRef<HTMLElement | null>(null);

  const hasChat = Boolean(state.dockedChat);
  const hasAnything = tabs.length > 0 || hasChat;
  const shown = state.open && hasAnything;

  const activeId = (() => {
    if (state.activeTabId === "@chat" && hasChat) return "@chat";
    if (state.activeTabId && tabs.some((t) => t.id === state.activeTabId)) return state.activeTabId;
    return tabs[0]?.id ?? (hasChat ? "@chat" : null);
  })();

  const chatActive = activeId === "@chat" && hasChat;

  useLayoutEffect(() => {
    if (!shown || typeof document === "undefined") return undefined;
    const root = document.documentElement;
    root.dataset.lensWholeScreenRight = chatActive ? "wide" : "open";
    return () => {
      delete root.dataset.lensWholeScreenRight;
    };
  }, [shown, chatActive]);

  useLayoutEffect(() => {
    const node = asideRef.current;
    if (!shown || !node || prefersReducedMotion() || typeof node.animate !== "function") {
      return undefined;
    }
    const release = beginMovement();
    let released = false;
    const done = () => {
      if (released) return;
      released = true;
      release();
    };
    const animation = node.animate(
      [{ transform: "translateX(100%)" }, { transform: "translateX(0)" }],
      { duration: DRAWER_ENTER_MS, easing: DRAWER_EASING },
    );
    animation.onfinish = done;
    animation.oncancel = done;
    return () => {
      animation.cancel();
      done();
    };
  }, [shown]);

  if (!shown || !store) return null;

  return (
    <aside
      ref={asideRef}
      className="lens-ws-right"
      data-whole-screen-right=""
      data-wide={chatActive ? "true" : undefined}
      aria-label="Right side of this window"
    >
      <div className="lens-ws-right-tabs" role="tablist" aria-label="Window tools">
        {tabs.map((tab) => {
          const selected = activeId === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              className="lens-ws-right-tab"
              aria-selected={selected}
              aria-pressed={selected}
              data-right-tab={tab.id}
              onClick={() => store.openRightTab(owner, tab.id)}
            >
              <span>{tab.label}</span>
              {typeof tab.badge === "number" && tab.badge > 0 ? (
                <small className="lens-ws-right-badge">{tab.badge}</small>
              ) : null}
            </button>
          );
        })}
        {state.dockedChat ? (
          <>
            {tabs.length > 0 ? <hr className="lens-ws-right-sep" aria-hidden="true" /> : null}
            <button
              type="button"
              role="tab"
              className="lens-ws-right-tab lens-ws-right-who"
              aria-selected={chatActive}
              aria-pressed={chatActive}
              data-right-tab="@chat"
              onClick={() => store.openRightTab(owner, "@chat")}
            >
              {state.dockedChat.avatar}
              <span>{state.dockedChat.title}</span>
            </button>
            {chatActive ? (
              <>
                <span className="lens-ws-right-spacer" />
                {state.dockedChat.onUndock ? (
                  <button
                    type="button"
                    className="lens-ws-right-action"
                    title="Back to the small chat"
                    aria-label="Back to the small chat"
                    onClick={() => {
                      const fn = state.dockedChat?.onUndock;
                      store.clearDockedChat(owner);
                      fn?.();
                    }}
                  >
                    <Minimize2 aria-hidden="true" />
                  </button>
                ) : null}
                <button
                  type="button"
                  className="lens-ws-right-action"
                  title="Close the chat"
                  aria-label="Close the chat"
                  onClick={() => {
                    const fn = state.dockedChat?.onClose;
                    store.clearDockedChat(owner);
                    fn?.();
                  }}
                >
                  <X aria-hidden="true" />
                </button>
              </>
            ) : null}
          </>
        ) : null}
      </div>
      <div className="lens-ws-right-body">
        {tabs.map((tab) => (
          <WholeScreenRightTarget
            key={tab.id}
            owner={owner}
            tabId={tab.id}
            shown={activeId === tab.id}
          />
        ))}
        {state.dockedChat ? (
          <div
            className="lens-ws-right-slot"
            data-whole-screen-right-tab="@chat"
            hidden={!chatActive || undefined}
            aria-hidden={!chatActive || undefined}
          >
            {state.dockedChat.content}
          </div>
        ) : null}
      </div>
    </aside>
  );
}
