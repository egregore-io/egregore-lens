import type { KeyboardEvent } from "react";

/** Mark the tab or its shell. An explicit empty id denotes a launcher with
 * no open tab; focusing it must never close the selected tab. */
export function paneTabShortcutTarget(id: string | null) {
  return { "data-pane-tab-id": id ?? "" };
}

export function paneTabStripAt(target: EventTarget | null) {
  const element = target instanceof Element ? target : document.activeElement;
  return element?.closest<HTMLElement>('[role="tablist"], [data-pane-tab-strip]');
}

/** Tab identities belong to their strip: a rail pane, a file, and a browser
 * tab each use their own close operation and policy. */
export function paneTabStripShortcuts(selectedId: string | null = null, closeTab?: (id: string) => void,
  /** Ctrl+Shift+Page Up or Page Down on a tab. */
  moveTab?: (id: string, step: -1 | 1) => void) {
  return {
    "data-pane-tab-strip": "",
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") &&
        event.target instanceof Element &&
        !event.target.closest(".lens-tab-hand") &&
        paneTabStripAt(event.target) === event.currentTarget
      ) {
        const currentTab = event.target.closest<HTMLElement>('[role="tab"]');
        if (currentTab) {
          const tabs = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]:not(:disabled):not([aria-disabled="true"])'),
          ).filter((tab) => !tab.closest(".lens-tab-hand"));
          const index = tabs.indexOf(currentTab);
          if (index >= 0 && tabs.length > 1) {
            const nextIndex =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? tabs.length - 1
                  : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
            const nextTab = tabs[nextIndex];
            if (nextTab) {
              event.preventDefault();
              event.stopPropagation();
              nextTab.focus();
              nextTab.click();
              return;
            }
          }
        }
      }
      const step = event.key === "PageUp" ? -1 : event.key === "PageDown" ? 1 : null;
      if (step && moveTab && event.shiftKey && (event.ctrlKey || event.metaKey) && !event.altKey) {
        const id = event.target instanceof Element && event.target.closest<HTMLElement>("[data-pane-tab-id]")?.dataset.paneTabId || selectedId;
        if (!id) return;
        event.preventDefault();
        event.stopPropagation();
        moveTab(id, step);
        return;
      }
      const close = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "w";
      if (!close) return;
      if (!(event.target instanceof Element) || paneTabStripAt(event.target) !== event.currentTarget) return;
      const tab = event.target.closest<HTMLElement>("[data-pane-tab-id]");
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || !closeTab) return;
      if (tab && event.currentTarget.contains(tab)) {
        if (tab.dataset.paneTabId) closeTab(tab.dataset.paneTabId);
      } else if (selectedId && !event.target.closest('[role="tab"]')) {
        closeTab(selectedId);
      }
    },
  };
}
