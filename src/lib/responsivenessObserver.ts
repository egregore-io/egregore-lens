/**
 * Always-on structured responsiveness telemetry for Lens desktop & phone (T-1888).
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
} | null {
  if (!(target instanceof Element)) return null;
  const el = target.closest(INTERACTIVE_SELECTOR);
  if (!el) return null;
  const paneEl = el.closest("[data-lens-pane], [data-pane]");
  const pane =
    paneEl?.getAttribute("data-lens-pane") ||
    paneEl?.getAttribute("data-pane") ||
    undefined;
  return {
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
