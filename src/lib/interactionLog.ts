// Always-on interaction logging for debugging "where am I / what did I click / what happened just
// before X". Everything goes to the console (the electron dev harness forwards it to the terminal)
// under the [lens:ix] prefix, and a rolling in-memory history is kept at window.__lensInteractions
// so you can dump "the last N things that happened" right before a crash/loop.

export interface InteractionEntry {
  t: number;
  at: string;
  category: string;
  message: string;
  details?: Record<string, unknown>;
}

const HISTORY_LIMIT = 300;
const history: InteractionEntry[] = [];

function clockLabel(t: number): string {
  // HH:MM:SS.mmm — enough to correlate with the console stream
  return new Date(t).toISOString().slice(11, 23);
}

export function recentInteractions(n = 40): InteractionEntry[] {
  return history.slice(-n);
}

export function logInteraction(
  category: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  const t = Date.now();
  const entry: InteractionEntry = {
    t,
    at: clockLabel(t),
    category,
    message,
    ...(details ? { details } : {}),
  };
  history.push(entry);
  if (history.length > HISTORY_LIMIT) history.shift();
  const renderedDetails = details ? ` ${safeJson(details)}` : "";
  // eslint-disable-next-line no-console
  console.info(`[lens:ix] ${entry.at} ${category} · ${message}${renderedDetails}`);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

// ---------------------------------------------------------------------------
// Loop detector — call detectLoop(key) from a state mutator; returns true once the same key fires
// too many times in a short window (a runaway render/effect loop). Used to break + diagnose the
// openSurface storm instead of letting React's "Maximum update depth" crash the whole app.
// ---------------------------------------------------------------------------

const loopWindow: Array<{ key: string; t: number }> = [];

export function detectLoop(
  key: string,
  threshold = 14,
  windowMs = 1000,
): boolean {
  const now = Date.now();
  loopWindow.push({ key, t: now });
  while (loopWindow.length > 0 && now - loopWindow[0]!.t > windowMs) {
    loopWindow.shift();
  }
  let same = 0;
  for (const entry of loopWindow) if (entry.key === key) same += 1;
  return same >= threshold;
}

// First app (src/) frame of the current call stack — i.e. "who triggered this".
export function callerFrame(skip = 2): string {
  const stack = (new Error().stack ?? "").split("\n").slice(skip + 1);
  const appLine =
    stack.find((line) => line.includes("/src/") && !line.includes("interactionLog")) ??
    stack[0] ??
    "";
  return appLine.trim().replace(/^at\s+/, "").slice(0, 140);
}

// ---------------------------------------------------------------------------
// Global click logging — "what am I trying to click".
// ---------------------------------------------------------------------------

function describeElement(target: Element | null): Record<string, unknown> {
  if (!target) return { tag: "(none)" };
  const actionable =
    target.closest(
      "button, a, [role='button'], [role='tab'], [role='menuitem'], [role='option'], " +
        "[data-pane-id], [data-surface-id], [data-testid], input, textarea, label, summary",
    ) ?? target;
  const className =
    typeof actionable.className === "string" ? actionable.className : "";
  const lensClasses = className
    .split(/\s+/)
    .filter((c) => c.startsWith("lens-"))
    .slice(0, 3)
    .join(" ");
  return {
    tag: actionable.tagName.toLowerCase(),
    text: (actionable.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60) || undefined,
    role: actionable.getAttribute("role") ?? undefined,
    label: actionable.getAttribute("aria-label") ?? undefined,
    title: actionable.getAttribute("title") ?? undefined,
    testid: actionable.getAttribute("data-testid") ?? undefined,
    paneId: actionable.getAttribute("data-pane-id") ?? undefined,
    surfaceId: actionable.getAttribute("data-surface-id") ?? undefined,
    cls: lensClasses || undefined,
    path: domPath(actionable),
  };
}

function domPath(el: Element): string {
  const parts: string[] = [];
  let cur: Element | null = el;
  for (let depth = 0; depth < 5 && cur; depth += 1) {
    let part = cur.tagName.toLowerCase();
    const lensCls =
      typeof cur.className === "string"
        ? cur.className.split(/\s+/).find((c) => c.startsWith("lens-"))
        : null;
    if (lensCls) part += `.${lensCls}`;
    parts.unshift(part);
    cur = cur.parentElement;
  }
  return parts.join(" > ");
}

// ---------------------------------------------------------------------------
// "What components are present" — the mounted surfaces/panes/pages right now. We read this
// straight off the DOM (every surface/pane carries data-surface-id / data-pane-id) so it
// reflects what the user actually SEES, and log the diff whenever it changes.
// ---------------------------------------------------------------------------

function presentComponents(): string[] {
  if (typeof document === "undefined") return [];
  const seen = new Set<string>();
  document
    .querySelectorAll<HTMLElement>(
      "[data-surface-id], [data-surface-kind], [data-pane-id], [data-app-page]",
    )
    .forEach((el) => {
      const surfaceId = el.getAttribute("data-surface-id");
      const kind =
        el.getAttribute("data-surface-kind") ?? el.getAttribute("data-kind");
      const paneId = el.getAttribute("data-pane-id");
      const page = el.getAttribute("data-app-page");
      const active = el.hasAttribute("data-surface-active") ? "*" : "";
      if (surfaceId) seen.add(`surface:${surfaceId}${kind ? `(${kind})` : ""}${active}`);
      else if (kind) seen.add(`surface:?(${kind})`);
      else if (paneId) seen.add(`pane:${paneId}`);
      else if (page) seen.add(`page:${page}`);
    });
  return [...seen].sort();
}

function diffSets(prev: Set<string>, next: Set<string>): {
  added: string[];
  removed: string[];
} {
  const added: string[] = [];
  const removed: string[] = [];
  for (const v of next) if (!prev.has(v)) added.push(v);
  for (const v of prev) if (!next.has(v)) removed.push(v);
  return { added, removed };
}

let installed = false;

export function installInteractionLogging(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;

  // -- clicks: capture phase so we log the intent even if a handler stops propagation.
  window.addEventListener(
    "pointerdown",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      logInteraction("click", "pointerdown", describeElement(target));
    },
    { capture: true },
  );

  // -- movement: log only when the actionable element UNDER the cursor changes (not every
  //    pixel), throttled — "what am I hovering / moving toward" without flooding the log.
  let lastHoverKey = "";
  let lastMoveAt = 0;
  window.addEventListener(
    "pointermove",
    (event) => {
      const now = Date.now();
      if (now - lastMoveAt < 120) return;
      lastMoveAt = now;
      const target = event.target instanceof Element ? event.target : null;
      const described = describeElement(target);
      const key = `${described.tag}|${described.testid ?? ""}|${described.surfaceId ?? ""}|${described.paneId ?? ""}|${described.text ?? ""}`;
      if (key === lastHoverKey) return;
      lastHoverKey = key;
      logInteraction("hover", "pointer over", described);
    },
    { capture: true, passive: true },
  );

  // -- focus: what control took focus (keyboard nav, autofocus, composer, etc.).
  window.addEventListener(
    "focusin",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      logInteraction("focus", "focusin", describeElement(target));
    },
    { capture: true },
  );

  // -- keyboard: log shortcuts and control keys only (never plain text — privacy + noise).
  window.addEventListener(
    "keydown",
    (event) => {
      const control =
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        ["Enter", "Escape", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(
          event.key,
        );
      if (!control) return;
      const combo = [
        event.metaKey ? "Cmd" : "",
        event.ctrlKey ? "Ctrl" : "",
        event.altKey ? "Alt" : "",
        event.shiftKey ? "Shift" : "",
        event.key,
      ]
        .filter(Boolean)
        .join("+");
      const target = event.target instanceof Element ? event.target : null;
      logInteraction("key", combo, { on: describeElement(target).tag });
    },
    { capture: true },
  );

  // -- present components: log the mounted-surface set on first paint, then diffs as the DOM
  //    mutates (debounced) — "what is on screen / what just mounted or unmounted".
  let presentSet = new Set(presentComponents());
  logInteraction("components", "present", { components: [...presentSet] });
  let mutateTimer: ReturnType<typeof setTimeout> | null = null;
  const observer = new MutationObserver(() => {
    if (mutateTimer) clearTimeout(mutateTimer);
    mutateTimer = setTimeout(() => {
      const next = new Set(presentComponents());
      const { added, removed } = diffSets(presentSet, next);
      if (added.length || removed.length) {
        presentSet = next;
        logInteraction("components", "changed", {
          added,
          removed,
          present: [...next],
        });
      }
    }, 250);
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // -- navigation history (back/forward / programmatic).
  window.addEventListener("popstate", () =>
    logInteraction("nav", "popstate", { path: location.pathname + location.hash }),
  );

  // Expose the rolling history for ad-hoc inspection / pasting after a crash.
  (window as unknown as { __lensInteractions?: unknown }).__lensInteractions = {
    recent: recentInteractions,
    all: () => history.slice(),
    present: presentComponents,
    dump: (n = 60) =>
      recentInteractions(n)
        .map(
          (e) =>
            `${e.at} ${e.category} · ${e.message}${e.details ? ` ${JSON.stringify(e.details)}` : ""}`,
        )
        .join("\n"),
  };

  logInteraction("boot", "interaction logging installed");
}
