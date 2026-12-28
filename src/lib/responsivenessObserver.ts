/**
 * Always-on structured responsiveness telemetry for Lens desktop & phone.
 *
 * Captures:
 * - Click/keypress to next visible paint frame (`interaction_paint`) on interactive controls
 * - UI main-thread long tasks > 50 ms (`ui_stall`) via PerformanceObserver
 * - Explicit helpers for per-pane first paint (`pane_first_paint`), history page loads
 *   (`history_load`), and agent launch/resume readiness (`lifecycle_ready`)
 *
 * Every mark flows through `recordLensPerfMark` -> `logs.append_perf_marks` -> unified `logs.db`.
 */

import { recordLensPerfMark } from "./perfMarks";

const INTERACTIVE_SELECTOR =
  "button, a, input, textarea, select, [role='button'], [role='tab'], [role='menuitem'], [role='option'], [data-lens-pane]";

// What was pressed, from the program's own names. Never a label or a text.
const CONTROLS: readonly (readonly [selector: string, name: string])[] = [
  ["[role='menuitem'], [role='menuitemcheckbox'], [role='menuitemradio']", "menu-item"],
  ["[role='tab']", "tab"],
  [".lens-composer-send", "composer-send"],
  [".lens-composer-model-chip", "composer-model"],
  [".lens-composer-control, .lens-composer-chip", "composer-control"],
  [".nx-tools-trigger", "session-tools"],
  [".lens-surface-frame-title", "pane-title"],
  [".nx-row-kebab", "row-menu"],
  [".nx-sess-open", "rail-agent"],
  [".nx-chan-row", "rail-channel"],
  [".lens-ws-entry", "rail-entry"],
  [".lens-dock-tab", "rail-dock"],
  [".lens-rail-place", "rail-place"],
  [".nx-list-row", "agent-list-row"],
  [".lens-shell-titlebar button", "title-bar"],
  [".lens-app-header button", "app-header"],
  [".lens-hovercard-content button", "preview-button"],
  ["[aria-modal='true'] button, [role='dialog'] button", "dialog-button"],
  [".lens-tiled-rail button", "rail-button"],
];

const PANE_ACTIONS = new Set([
  "expand", "split-right", "split-down", "move-to-main", "move-to-right", "move-tab-left", "move-tab-right", "open-as-tab-in-main", "dock-left",
  "dock-right", "dock-center", "dock-bottom", "pop-out", "move-to-window", "copy-link", "keep-open", "close",
  "close-others", "more",
]);

function controlName(el: Element): string | undefined {
  const action = el.getAttribute("data-frame-action");
  if (action && PANE_ACTIONS.has(action)) return `pane-${action}`;
  return CONTROLS.find(([selector]) => el.matches(selector))?.[1];
}

let installed = false;
let longTaskObserver: PerformanceObserver | null = null;
let pointerListener: ((event: Event) => void) | null = null;
let keyListener: ((event: Event) => void) | null = null;

function mintClientTraceId(): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 18)
      : `${Date.now().toString(16)}${Math.random().toString(16).slice(2, 12)}`.slice(0, 18);
  return `tr_${rand}`;
}

function viewportSurface(): "phone" | "desktop" {
  if (typeof window === "undefined") return "desktop";
  return window.innerWidth <= 768 ? "phone" : "desktop";
}

function describeInteractiveTarget(target: EventTarget | null): {
  tag: string;
  role: string;
  pane?: string;
  control?: string;
} | null {
  if (!(target instanceof Element)) return null;
  const el = target.closest(INTERACTIVE_SELECTOR);
  if (!el) return null;
  const paneEl = el.closest("[data-lens-pane], [data-pane]");
  const pane =
    paneEl?.getAttribute("data-lens-pane") ||
    paneEl?.getAttribute("data-pane") ||
    undefined;
  const control = controlName(el);
  return {
    ...(control ? { control } : {}),
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute("role") || el.tagName.toLowerCase(),
    ...(pane ? { pane } : {}),
  };
}

function scheduleInteractionPaint(trigger: "click" | "keydown", target: EventTarget | null): void {
  const info = describeInteractiveTarget(target);
  if (!info) return;
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const traceId = mintClientTraceId();
  const surface = viewportSurface();
  const finish = () => {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    recordLensPerfMark("interaction_paint", Math.max(0, now - startedAt), {
      source: surface,
      trace_id: traceId,
      details: {
        trigger,
        surface,
        tag: info.tag,
        role: info.role,
        ...(info.pane ? { pane: info.pane } : {}),
        ...(info.control ? { control: info.control } : {}),
      },
    });
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      requestAnimationFrame(finish);
    });
  } else {
    setTimeout(finish, 0);
  }
}

/** Install always-on click/keypress-to-paint and main-thread longtask observers (idempotent). */
export function installResponsivenessObserver(): void {
  if (installed || typeof window === "undefined" || typeof document === "undefined") {
    return;
  }
  installed = true;

  pointerListener = (event: Event) => {
    scheduleInteractionPaint("click", event.target);
  };
  keyListener = (event: Event) => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key === "Enter" || keyEvent.key === "Escape" || keyEvent.key === " " || keyEvent.key === "Tab") {
      scheduleInteractionPaint("keydown", event.target);
    }
  };
  document.addEventListener("pointerdown", pointerListener, { capture: true, passive: true });
  document.addEventListener("keydown", keyListener, { capture: true, passive: true });

  if (typeof PerformanceObserver !== "undefined") {
    try {
      const supported = (PerformanceObserver as unknown as { supportedEntryTypes?: string[] })
        .supportedEntryTypes;
      if (!supported || supported.includes("longtask")) {
        longTaskObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration >= 50) {
              recordLensPerfMark("ui_stall", entry.duration, {
                source: viewportSurface(),
                trace_id: mintClientTraceId(),
                details: {
                  entry_name: entry.name || "longtask",
                  surface: viewportSurface(),
                },
              });
            }
          }
        });
        longTaskObserver.observe({ entryTypes: ["longtask"] });
      }
    } catch {
      longTaskObserver = null;
    }
  }
}

export function recordPaneFirstPaint(
  pane: string,
  durationMs: number,
  options?: { trace_id?: string; session_id?: string; agent?: string; details?: Record<string, unknown> },
): void {
  recordLensPerfMark("pane_first_paint", durationMs, {
    source: viewportSurface(),
    trace_id: options?.trace_id ?? mintClientTraceId(),
    agent: options?.agent,
    session_id: options?.session_id,
    details: { pane, surface: viewportSurface(), ...(options?.details ?? {}) },
  });
}

export function recordHistoryLoad(
  durationMs: number,
  options?: { trace_id?: string; session_id?: string; agent?: string; rows?: number; source?: string },
): void {
  recordLensPerfMark("history_load", durationMs, {
    source: options?.source ?? viewportSurface(),
    trace_id: options?.trace_id ?? mintClientTraceId(),
    agent: options?.agent,
    session_id: options?.session_id,
    details: {
      surface: viewportSurface(),
      ...(typeof options?.rows === "number" ? { rows: options.rows } : {}),
    },
  });
}

export function recordLifecycleReady(
  operation: "launch" | "resume" | "restart",
  durationMs: number,
  options?: { trace_id?: string; session_id?: string; agent?: string; harness?: string },
): void {
  recordLensPerfMark("lifecycle_ready", durationMs, {
    source: viewportSurface(),
    trace_id: options?.trace_id ?? mintClientTraceId(),
    agent: options?.agent,
    session_id: options?.session_id,
    details: {
      operation,
      surface: viewportSurface(),
      ...(options?.harness ? { harness: options.harness } : {}),
    },
  });
}

export function resetResponsivenessObserverForTest(): void {
  if (pointerListener && typeof document !== "undefined") {
    document.removeEventListener("pointerdown", pointerListener, { capture: true });
  }
  if (keyListener && typeof document !== "undefined") {
    document.removeEventListener("keydown", keyListener, { capture: true });
  }
  if (longTaskObserver) {
    try {
      longTaskObserver.disconnect();
    } catch {
      // ignore
    }
  }
  pointerListener = null;
  keyListener = null;
  longTaskObserver = null;
  installed = false;
}
