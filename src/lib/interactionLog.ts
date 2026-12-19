// Dev interaction logging for debugging "where am I / what did I click / what happened just
// before X". Entries go to the console under the [lens:ix] prefix, a rolling in-memory history is
// kept at window.__lensInteractions, and dev Electron/Tauri runs batch them into the Logs domain's
// lens-interactions source so they can be filtered beside runtime logs.
//
// Gated on the shared dev-logging switch plus VITE_LENS_INTERACTION_LOGS: prod
// folds `import.meta.env.DEV` to false unless a prealpha build sets
// VITE_LENS_PRESERVE_LOGGING, and dev performance runs can set
// VITE_LENS_INTERACTION_LOGS=off/false/0 to avoid installing listeners at all.

import { loggingEnabled } from "./devLogging";
import { devLogStreamBuildEnabled, type DevLogEnv } from "./devLogFlags";
import {
  appendRuntimeLogInteractions,
  runtimeLogPersistenceAvailable,
} from "../runtime/logPersistence";

export interface InteractionEntry {
  t: number;
  at: string;
  category: string;
  message: string;
  details?: Record<string, unknown>;
}

interface PersistedInteractionEntry extends InteractionEntry {
  session_id?: string;
  agent_id?: string;
  task_id?: string;
  branch_id?: string;
}

const ACTIVE_SESSION_STORAGE_KEY = "egregore-lens.active-session-id";
const HISTORY_LIMIT = 300;
const PERSIST_BATCH_LIMIT = 50;
const MAX_PERSIST_QUEUE = 200;
const PERSIST_FLUSH_MS = 500;
const history: InteractionEntry[] = [];
let persistQueue: PersistedInteractionEntry[] = [];
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistInFlight = false;
let persistConsecutiveFailures = 0;
let persistDisabledAfterFailures = false;
const MAX_PERSIST_FAILURES = 3;

export function interactionLoggingBuildEnabled(
  env: DevLogEnv = import.meta.env,
): boolean {
  return devLogStreamBuildEnabled("interaction", env);
}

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
  if (!interactionLoggingBuildEnabled() || !loggingEnabled()) return;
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
  schedulePersist(entry);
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

function schedulePersist(entry: InteractionEntry): void {
  if (
    !interactionLoggingBuildEnabled() ||
    !runtimeLogPersistenceAvailable() ||
    persistDisabledAfterFailures
  ) {
    return;
  }
  const persisted = toPersistedEntry(entry);
  persistQueue.push(persisted);
  if (persistQueue.length > MAX_PERSIST_QUEUE) {
    persistQueue.splice(0, persistQueue.length - MAX_PERSIST_QUEUE);
  }
  if (persistQueue.length >= PERSIST_BATCH_LIMIT) {
    flushPersistQueue();
    return;
  }
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    flushPersistQueue();
  }, PERSIST_FLUSH_MS);
}

function flushPersistQueue(): void {
  if (persistInFlight || persistQueue.length === 0 || persistDisabledAfterFailures) return;
  const batch = persistQueue.splice(0, PERSIST_BATCH_LIMIT);
  persistInFlight = true;
  void appendRuntimeLogInteractions(batch)
    .then(() => {
      persistConsecutiveFailures = 0;
    })
    .catch((error: unknown) => {
      persistConsecutiveFailures += 1;
      const errMsg = error instanceof Error ? error.message : String(error);
      console.warn(
        `[renderer.log_persist.failed] stream=interactions attempt=${persistConsecutiveFailures}/${MAX_PERSIST_FAILURES}: ${errMsg}`,
      );
      if (persistConsecutiveFailures >= MAX_PERSIST_FAILURES) {
        persistDisabledAfterFailures = true;
        persistQueue = [];
        console.warn(
          `[renderer.log_persist.disabled] stream=interactions disabled after ${MAX_PERSIST_FAILURES} consecutive failures`,
        );
      }
    })
    .finally(() => {
      persistInFlight = false;
      if (persistQueue.length > 0 && !persistDisabledAfterFailures) {
        flushPersistQueue();
      }
    });
}

function toPersistedEntry(entry: InteractionEntry): PersistedInteractionEntry {
  const details = entry.details ?? {};
  const session_id =
    stringDetail(details, "session_id") ?? stringDetail(details, "sessionId") ?? activeSessionId();
  return {
    ...entry,
    details: sanitizeDetails(details),
    session_id,
    agent_id: stringDetail(details, "agent_id") ?? stringDetail(details, "agentId"),
    task_id: stringDetail(details, "task_id") ?? stringDetail(details, "taskId"),
    branch_id: stringDetail(details, "branch_id") ?? stringDetail(details, "branchId"),
  };
}

const REDACTED_INTERACTION_KEYS = new Set(["text", "title"]);

function stripSensitiveInteractionFields(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveInteractionFields(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (REDACTED_INTERACTION_KEYS.has(k.toLowerCase())) continue;
    out[k] = stripSensitiveInteractionFields(v, depth + 1);
  }
  return out;
}

export function sanitizeInteractionDetails(details: Record<string, unknown>): Record<string, unknown> | undefined {
  const json = safeJson(details);
  try {
    return stripSensitiveInteractionFields(JSON.parse(json)) as Record<string, unknown>;
  } catch {
    return { value: String(details) };
  }
}

function sanitizeDetails(details: Record<string, unknown>): Record<string, unknown> | undefined {
  return sanitizeInteractionDetails(details);
}

function stringDetail(details: Record<string, unknown>, key: string): string | undefined {
  const value = details[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function activeSessionId(): string | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const value = window.localStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
    return value && value.trim() ? value.trim() : undefined;
  } catch {
    return undefined;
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
    role: actionable.getAttribute("role") ?? undefined,
    label: actionable.getAttribute("aria-label") ?? undefined,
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
  // Compile-time gate: a production build folds this to `false`, so the bundler
  // removes the entire body — no global listeners, no MutationObserver, nothing
  // running in prod. The runtime pause toggle (in logInteraction) silences the
  // stream in dev without detaching the listeners.
  if (!interactionLoggingBuildEnabled()) return;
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

  // -- drag gestures: track pointerdown → move-past-threshold → up as ONE gesture so we get a
  //    "drag start / drag end" pair with travel distance, not a flood of moves. This is the
  //    pointer-driven drag (panes, splitters, resize handles, sliders).
  let drag: { x: number; y: number; el: Record<string, unknown>; moved: boolean } | null = null;
  window.addEventListener(
    "pointerdown",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      drag = { x: event.clientX, y: event.clientY, el: describeElement(target), moved: false };
    },
    { capture: true },
  );
  window.addEventListener(
    "pointermove",
    (event) => {
      if (!drag) return;
      const dist = Math.hypot(event.clientX - drag.x, event.clientY - drag.y);
      if (!drag.moved && dist >= 4) {
        drag.moved = true;
        logInteraction("drag", "drag start", { from: { x: drag.x, y: drag.y }, on: drag.el });
      }
    },
    { capture: true, passive: true },
  );
  window.addEventListener(
    "pointerup",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (drag?.moved) {
        const dist = Math.round(Math.hypot(event.clientX - drag.x, event.clientY - drag.y));
        logInteraction("drag", "drag end", {
          to: { x: event.clientX, y: event.clientY },
          dist,
          on: describeElement(target),
        });
      } else {
        logInteraction("click", "pointerup", describeElement(target));
      }
      drag = null;
    },
    { capture: true },
  );

  // -- native HTML5 drag-and-drop (file drops, draggable items).
  for (const type of ["dragstart", "drop", "dragend"] as const) {
    window.addEventListener(
      type,
      (event) => {
        const target = event.target instanceof Element ? event.target : null;
        const dt = (event as DragEvent).dataTransfer;
        logInteraction("dnd", type, {
          on: describeElement(target),
          types: dt ? [...dt.types] : undefined,
          files: dt?.files?.length || undefined,
        });
      },
      { capture: true },
    );
  }

  // -- scroll: which scroll container moved + its position, throttled (not every frame).
  let lastScrollAt = 0;
  window.addEventListener(
    "scroll",
    (event) => {
      const now = Date.now();
      if (now - lastScrollAt < 150) return;
      lastScrollAt = now;
      const target = event.target;
      const el = target instanceof Element ? target : null;
      logInteraction("scroll", "scroll", {
        on: el ? describeElement(el).path : "window",
        top: el ? el.scrollTop : window.scrollY,
        left: el ? el.scrollLeft : window.scrollX,
      });
    },
    { capture: true, passive: true },
  );

  // -- window resize (debounced) — viewport changes that reflow the layout.
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener("resize", () => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      logInteraction("resize", "window", { w: window.innerWidth, h: window.innerHeight });
    }, 200);
  });

  // -- form input: log THAT a control changed + its length (not the plain text — privacy).
  //    Full payloads live in the dev-only dataLog; this stays safe for the always-on stream.
  window.addEventListener(
    "input",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const value =
        target && "value" in target ? String((target as HTMLInputElement).value ?? "") : "";
      logInteraction("input", "input", { ...describeElement(target), len: value.length });
    },
    { capture: true },
  );

  // -- visibility: tab/window focus + show/hide (streams pause when hidden — correlates gaps).
  document.addEventListener("visibilitychange", () =>
    logInteraction("visibility", document.visibilityState),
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
