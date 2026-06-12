// UI/workbench event logging. Transitions funnel through here so behavior is
// inspectable live from the console (WebKit inspector at 127.0.0.1:9229):
// filter on "[lens:" to follow layout, view, and pane activity. uiDebug is
// state narration (console verbose level); uiWarn flags contract violations,
// e.g. an operation blocked by the active view's slot locks.

export function uiDebug(scope: string, message: string, data?: unknown): void {
  if (data !== undefined) console.debug(`[lens:${scope}] ${message}`, data);
  else console.debug(`[lens:${scope}] ${message}`);
}

export function uiWarn(scope: string, message: string, data?: unknown): void {
  if (data !== undefined) console.warn(`[lens:${scope}] ${message}`, data);
  else console.warn(`[lens:${scope}] ${message}`);
}
