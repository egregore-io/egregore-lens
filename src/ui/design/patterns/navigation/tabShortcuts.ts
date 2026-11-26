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
export function paneTabStripShortcuts(selectedId: string | null = null, closeTab?: (id: string) => void) {
  return {
    "data-pane-tab-strip": "",
    onKeyDown(event: KeyboardEvent<HTMLElement>) {
      if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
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
