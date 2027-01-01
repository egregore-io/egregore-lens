/**
 * Always-on structured responsiveness telemetry for Lens desktop & phone.
 *
 * Captures:
 * - Click/keypress to next visible paint frame (`interaction_paint`) on interactive controls
 * - UI main-thread long tasks > 50 ms (`ui_stall`) via PerformanceObserver, with the open page and the last press
 * - Slow page switches (`pane_first_paint`): from, to, and the time until the new page is finished
 * - Explicit helpers for per-pane first paint (`pane_first_paint`), history page loads
 *   (`history_load`), and agent launch/resume readiness (`lifecycle_ready`)
 *
 * Every mark flows through `recordLensPerfMark` -> `logs.append_perf_marks` -> unified `logs.db`.
 */

import { flushLensPerfMarks, recordLensPerfMark } from "./perfMarks";
import { logRendererEvent } from "./rendererLog";
import { layerName } from "./windowLayers";

const INTERACTIVE_SELECTOR =
  "button, a, input, textarea, select, [role='button'], [role='tab'], [role='menuitem'], [role='option'], [data-lens-pane]";
const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);
const TYPING_SUMMARY_INTERVAL_MS = 2000;
const MAX_TYPING_SAMPLES = 256;

type TypingContext = {
  fieldKind: string;
  textLenStep: 0 | 100 | 1000 | 10000;
  pickerOpen: boolean;
  visibleChats: number;
};

type TypingSample = {
  totalMs: number;
  queueWaitMs: number;
  handlerToPaintMs: number;
};

const TEXT_FIELDS: readonly (readonly [selector: string, name: string])[] = [
  ["textarea.lens-composer-input", "composer"],
  [".lens-task-title-field", "ticket-title"],
  [".lens-task-text-field", "ticket-field"],
  [".lens-comments-mention-field textarea, .lens-comments-mention-field input", "comment-field"],
  [".lens-task-open textarea, .lens-task-open input, .ticket-brief textarea, .ticket-brief input, .ticket-say-box textarea, .ticket-field-edit textarea", "ticket-field"],
  ["[data-lens-pane='settings'] textarea, [data-lens-pane='settings'] input, .lens-settings-page textarea, .lens-settings-page input, .lens-settings-main textarea, .lens-settings-main input, .lens-settings textarea, .lens-settings input", "settings-field"],
  ["[role='dialog'] textarea, [role='dialog'] input, [aria-modal='true'] textarea, [aria-modal='true'] input", "dialog-field"],
  ["input[type='search'], [role='searchbox']", "search-field"],
  [".lens-page-frame textarea, .lens-page-frame input", "page-field"],
];

function classifyTextField(target: EventTarget | null): string {
  if (!(target instanceof Element)) return "other-text-field";
  for (const [selector, name] of TEXT_FIELDS) {
    if (target.matches(selector)) return name;
  }
  return "other-text-field";
}

function textLengthStep(target: EventTarget | null): 0 | 100 | 1000 | 10000 {
  let len = 0;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
    len = target.value.length;
  } else if (target instanceof HTMLElement && target.isContentEditable) {
    len = target.textContent?.length ?? 0;
  }
  if (len >= 10000) return 10000;
  if (len >= 1000) return 1000;
  if (len >= 100) return 100;
  return 0;
}

function isPickerOpenForField(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.getAttribute("aria-expanded") === "true") return true;
  if (target.getAttribute("data-command-menu-open") === "true") return true;
  const scope = target.closest(".lens-composer-chrome, .lens-comments-mention-field");
  if (scope?.querySelector("[role='listbox']:not([hidden])")) return true;
  return false;
}

function countVisibleChats(): number {
  if (typeof document === "undefined") return 0;
  let count = 0;
  for (const el of document.querySelectorAll(".lens-chat-shell-root, [data-lens-pane='chat']")) {
    if (!el.hasAttribute("hidden") && !el.closest("[hidden],[inert]")) count += 1;
  }
  return count;
}

function captureTypingContext(target: EventTarget | null): TypingContext {
  return {
    fieldKind: classifyTextField(target),
    textLenStep: textLengthStep(target),
    pickerOpen: isPickerOpenForField(target),
    visibleChats: countVisibleChats(),
  };
}

function sameTypingContext(a: TypingContext | null, b: TypingContext): boolean {
  return Boolean(
    a &&
      a.fieldKind === b.fieldKind &&
      a.textLenStep === b.textLenStep &&
      a.pickerOpen === b.pickerOpen &&
      a.visibleChats === b.visibleChats,
  );
}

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

type Press = Readonly<{ name: string; at: number }>;
let lastPress: Press | null = null;
let clickListener: ((event: Event) => void) | null = null;
let switchWatch = 0;
let skippedFrames = 0;
let skippedFramesMs = 0;

const PAGE_NAME_RE = /^[a-z][a-z-]{0,31}$/;
const PAGE_CHANGE_WAIT_MS = 500;
const PAGE_FINISH_WAIT_MS = 3000;
const PAGE_SWITCH_SLOW_MS = 50;
/** Shorter than two frames at 60 Hz. */
const QUIET_FRAME_MS = 25;
const QUIET_FRAMES = 3;

/** The page in the centre by the program's own name for it: a kind of tab, or a tab of a project. Never a title. */
function openPage(): string {
  const shown = (el: Element) => !el.closest("[hidden],[inert]");
  for (const frame of document.querySelectorAll("[data-region='main'] [data-surface-kind]")) {
    if (!shown(frame)) continue;
    const kind = frame.getAttribute("data-surface-kind") ?? "";
    if (!PAGE_NAME_RE.test(kind)) return "other";
    const tab = frame.querySelector("#project-dashboard-panel")?.getAttribute("aria-labelledby")?.replace(/^project-dashboard-tab-/, "");
    return tab ? `${kind}/${PAGE_NAME_RE.test(tab) ? tab : "other"}` : kind;
  }
  return "none";
}

/** Follows the frames after a press until the page in the centre has changed and the window is quiet again. */
function watchPageSwitch(press: Press, from: string): void {
  if (typeof requestAnimationFrame !== "function") return;
  const watch = ++switchWatch;
  const epoch = paintEpoch;
  let previous = performance.now();
  let changedAt: number | null = null;
  let longestFrame = 0;
  let quiet = 0;
  const step = () => {
    if (watch !== switchWatch || epoch !== paintEpoch) return;
    const now = performance.now();
    const frame = now - previous;
    previous = now;
    longestFrame = Math.max(longestFrame, frame);
    if (changedAt === null) {
      if (openPage() !== from) changedAt = now;
      else if (now - press.at < PAGE_CHANGE_WAIT_MS) return void requestAnimationFrame(step);
      else return;
    }
    quiet = frame <= QUIET_FRAME_MS ? quiet + 1 : 0;
    if (quiet < QUIET_FRAMES && now - press.at < PAGE_FINISH_WAIT_MS) return void requestAnimationFrame(step);
    if (longestFrame < PAGE_SWITCH_SLOW_MS && changedAt - press.at < PAGE_SWITCH_SLOW_MS) return;
    recordPaneFirstPaint(openPage(), now - press.at, {
      details: { from, press: press.name, changed_ms: Math.round(changedAt - press.at), longest_frame_ms: Math.round(longestFrame) },
    });
  };
  requestAnimationFrame(step);
}

let installed = false;
let longTaskObserver: PerformanceObserver | null = null;
let loafObserver: PerformanceObserver | null = null;
let roErrorListener: ((event: ErrorEvent) => void) | null = null;
let pointerListener: ((event: Event) => void) | null = null;
let keyListener: ((event: Event) => void) | null = null;
let pageHideListener: (() => void) | null = null;
let visibilityListener: (() => void) | null = null;
let typingSamples: TypingSample[] = [];
let typingContext: TypingContext | null = null;
let typingFlushTimer: ReturnType<typeof setTimeout> | null = null;
let paintEpoch = 0;
let lastLoafLogAt = 0;
let lastRoLoopLogAt = 0;
const RO_LOOP_RE = /ResizeObserver loop/i;

function diagSwitchOn(key: string): boolean {
  try {
    return typeof localStorage === "undefined" || localStorage.getItem(key) !== "0";
  } catch {
    return true;
  }
}

function shortSourceName(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  const cleaned = rawUrl.split(/[?#]/, 1)[0] ?? rawUrl;
  const parts = cleaned.split("/");
  return parts[parts.length - 1] || cleaned;
}

const ALLOWED_REGIONS = new Set(["left", "main", "right", "bottom"]);
const ALLOWED_PANES = new Set([
  "chat",
  "files",
  "browser",
  "mockups",
  "context",
  "shell",
  "terminal",
  "logs",
  "events",
  "settings",
  "page",
]);
const STRUCTURAL_CLASS_RE = /^(?:lens|nx)-[a-z0-9_-]{1,36}$/;

function describeObservedElement(target: Element | undefined): string {
  if (!target) return "unknown";
  const tag = /^[a-z][a-z0-9-]{0,24}$/i.test(target.tagName)
    ? target.tagName.toLowerCase()
    : "el";
  const rawRegion = target.getAttribute("data-region");
  const region = rawRegion && ALLOWED_REGIONS.has(rawRegion) ? rawRegion : "";
  const rawPane = target.getAttribute("data-lens-pane");
  const pane = rawPane && ALLOWED_PANES.has(rawPane) ? rawPane : "";
  const structuralClasses =
    typeof target.className === "string" && target.className.trim()
      ? target.className
          .trim()
          .split(/\s+/)
          .filter((token) => STRUCTURAL_CLASS_RE.test(token))
          .slice(0, 2)
      : [];
  const cls = structuralClasses.length ? `.${structuralClasses.join(".")}` : "";
  const attrs = `${region ? `[region=${region}]` : ""}${pane ? `[pane=${pane}]` : ""}`;
  return `${tag}${cls}${attrs}`.slice(0, 120);
}

function extractCreatorSite(stack: string | undefined): string {
  if (!stack) return "unknown";
  const lines = stack.split("\n");
  for (const line of lines.slice(1)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.includes("responsivenessObserver")) continue;
    const match = trimmed.match(/([^/\s()]+:\d+(?::\d+)?)/);
    if (match?.[1]) return match[1].slice(0, 96);
  }
  return "unknown";
}

function installResizeObserverLoopAttribution(): void {
  if (typeof window === "undefined" || typeof window.ResizeObserver !== "function") return;
  if (!diagSwitchOn("lens.diagnostics.resizeObserverLoop")) return;
  const NativeRO = window.ResizeObserver;
  if ((NativeRO as unknown as { __lensWrapped?: boolean }).__lensWrapped) return;
  const recentCallbacks: Array<{ site: string; target: string; ts: number }> = [];

  class AttributedResizeObserver extends NativeRO {
    private readonly __lensSite: string;
    constructor(callback: ResizeObserverCallback) {
      const site = extractCreatorSite(new Error().stack);
      super((entries, observer) => {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        const target = entries[0]?.target;
        recentCallbacks.push({
          site,
          target: describeObservedElement(target),
          ts: now,
        });
        if (recentCallbacks.length > 8) recentCallbacks.shift();
        callback(entries, observer);
      });
      this.__lensSite = site;
    }
    override observe(target: Element, options?: ResizeObserverOptions): void {
      void this.__lensSite;
      super.observe(target, options);
    }
  }
  (AttributedResizeObserver as unknown as { __lensWrapped?: boolean }).__lensWrapped = true;
  window.ResizeObserver = AttributedResizeObserver as typeof ResizeObserver;

  roErrorListener = (event: ErrorEvent) => {
    const msg = event.message || "";
    if (!RO_LOOP_RE.test(msg)) return;
    const nowMs = Date.now();
    if (nowMs - lastRoLoopLogAt < 1000) return;
    lastRoLoopLogAt = nowMs;
    const recent = recentCallbacks.slice(-3).map((r) => `${r.site} (${r.target})`);
    const details = {
      surface: viewportSurface(),
      culprits: recent,
    };
    logRendererEvent("warn", "perf.ro_loop", `ResizeObserver loop: ${recent.join(" | ") || "unknown"}`, {
      details,
    });
    recordLensPerfMark("ui_stall", 0, {
      source: viewportSurface(),
      trace_id: mintClientTraceId(),
      details: {
        entry_name: "resize_observer_loop",
        surface: viewportSurface(),
        culprits: recent.join(" | "),
      },
    });
  };
  window.addEventListener("error", roErrorListener);
}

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

function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLTextAreaElement) return true;
  if (target instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has((target.type || "text").toLowerCase());
  }
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return target.closest("[contenteditable='true'], [role='textbox']") !== null;
}

function measureEventStart(event: Event): { startedAt: number; queueWaitMs: number; handlerStart: number } {
  const handlerStart = typeof performance !== "undefined" ? performance.now() : Date.now();
  const rawTs = event.timeStamp;
  const startedAt =
    typeof rawTs === "number" && Number.isFinite(rawTs) && rawTs >= 0 && rawTs <= handlerStart + 1
      ? rawTs
      : handlerStart;
  return {
    startedAt,
    handlerStart,
    queueWaitMs: Math.max(0, handlerStart - startedAt),
  };
}

function percentileMs(values: readonly number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return +sorted[idx]!.toFixed(1);
}

/** Flush accumulated text-field keystroke timings as one summary mark (zero keys or text). */
export function flushTypingSummary(): void {
  if (typingFlushTimer !== null) {
    clearTimeout(typingFlushTimer);
    typingFlushTimer = null;
  }
  if (typingSamples.length === 0) return;
  const batch = typingSamples;
  const ctx = typingContext;
  typingSamples = [];
  typingContext = null;
  const totals = batch.map((s) => s.totalMs);
  const queues = batch.map((s) => s.queueWaitMs);
  const handlers = batch.map((s) => s.handlerToPaintMs);
  const p50 = percentileMs(totals, 50);
  const surface = viewportSurface();
  recordLensPerfMark("interaction_paint", p50, {
    source: surface,
    trace_id: mintClientTraceId(),
    details: {
      trigger: "typing_summary",
      surface,
      ...(ctx
        ? {
            field_kind: ctx.fieldKind,
            text_len_step: ctx.textLenStep,
            picker_open: ctx.pickerOpen,
            visible_chats: ctx.visibleChats,
          }
        : {}),
      count: batch.length,
      p50_ms: p50,
      p95_ms: percentileMs(totals, 95),
      max_ms: +Math.max(...totals).toFixed(1),
      queue_wait_p50_ms: percentileMs(queues, 50),
      queue_wait_max_ms: +Math.max(...queues).toFixed(1),
      handler_to_paint_p50_ms: percentileMs(handlers, 50),
      handler_to_paint_p95_ms: percentileMs(handlers, 95),
      over_16_count: totals.filter((v) => v > 16).length,
      over_50_count: totals.filter((v) => v > 50).length,
    },
  });
}

function recordTypingSample(sample: TypingSample, ctx: TypingContext): void {
  if (typingContext && !sameTypingContext(typingContext, ctx)) {
    flushTypingSummary();
  }
  if (!typingContext) typingContext = ctx;
  if (typingSamples.length >= MAX_TYPING_SAMPLES) typingSamples.shift();
  typingSamples.push(sample);
  if (typingFlushTimer === null) {
    typingFlushTimer = setTimeout(flushTypingSummary, TYPING_SUMMARY_INTERVAL_MS);
  }
}

function flushOnHide(): void {
  paintEpoch += 1;
  flushTypingSummary();
  void flushLensPerfMarks();
}

function scheduleAfterPaint(callback: () => void): void {
  const capturedEpoch = paintEpoch;
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => {
      if (capturedEpoch !== paintEpoch) return;
      requestAnimationFrame(() => {
        if (capturedEpoch !== paintEpoch) return;
        callback();
      });
    });
  } else {
    setTimeout(() => {
      if (capturedEpoch !== paintEpoch) return;
      callback();
    }, 0);
  }
}

function scheduleTypingKeyPaint(event: Event): void {
  const { startedAt, handlerStart, queueWaitMs } = measureEventStart(event);
  lastPress = { name: "typing", at: startedAt };
  const ctx = captureTypingContext(event.target);
  scheduleAfterPaint(() => {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    recordTypingSample(
      {
        totalMs: Math.max(0, now - startedAt),
        queueWaitMs,
        handlerToPaintMs: Math.max(0, now - handlerStart),
      },
      ctx,
    );
  });
}

function scheduleInteractionPaint(trigger: "click" | "keydown", event: Event): void {
  const info = describeInteractiveTarget(event.target);
  const { startedAt, handlerStart, queueWaitMs } = measureEventStart(event);
  if (!info) {
    // Beside every control, for example next to a pop-up to close it: the layer that took the press.
    if (trigger === "click" && event.target instanceof Element) lastPress = { name: `beside:${layerName(event.target)}`, at: startedAt };
    return;
  }
  lastPress = { name: info.control ?? info.role, at: startedAt };
  const traceId = mintClientTraceId();
  const surface = viewportSurface();
  scheduleAfterPaint(() => {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    recordLensPerfMark("interaction_paint", Math.max(0, now - startedAt), {
      source: surface,
      trace_id: traceId,
      details: {
        trigger,
        surface,
        tag: info.tag,
        role: info.role,
        queue_wait_ms: +queueWaitMs.toFixed(1),
        handler_to_paint_ms: +Math.max(0, now - handlerStart).toFixed(1),
        ...(info.pane ? { pane: info.pane } : {}),
        ...(info.control ? { control: info.control } : {}),
      },
    });
  });
}

/** Install always-on click/keypress-to-paint and main-thread longtask observers (idempotent). */
export function installResponsivenessObserver(): void {
  if (installed || typeof window === "undefined" || typeof document === "undefined") {
    return;
  }
  installed = true;

  pointerListener = (event: Event) => {
    scheduleInteractionPaint("click", event);
  };
  // A page changes on the click, after the button is let go.
  clickListener = (event: Event) => {
    const info = describeInteractiveTarget(event.target);
    if (info) watchPageSwitch({ name: info.control ?? info.role, at: measureEventStart(event).startedAt }, openPage());
  };
  keyListener = (event: Event) => {
    if (isTextInputTarget(event.target)) {
      scheduleTypingKeyPaint(event);
      return;
    }
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key === "Enter" || keyEvent.key === "Escape" || keyEvent.key === " " || keyEvent.key === "Tab") {
      scheduleInteractionPaint("keydown", event);
    }
  };
  pageHideListener = () => flushOnHide();
  visibilityListener = () => {
    if (document.visibilityState === "hidden") flushOnHide();
  };
  document.addEventListener("pointerdown", pointerListener, { capture: true, passive: true });
  document.addEventListener("click", clickListener, { capture: true, passive: true });
  document.addEventListener("keydown", keyListener, { capture: true, passive: true });
  window.addEventListener("pagehide", pageHideListener);
  document.addEventListener("visibilitychange", visibilityListener);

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
      if (!supported || supported.includes("long-animation-frame")) {
        if (diagSwitchOn("lens.diagnostics.loaf")) {
          loafObserver = new PerformanceObserver((list) => {
            const nowMs = Date.now();
            const slow = list.getEntries().filter((entry) => entry.duration >= 50);
            if (!slow.length) return;
            // One a second is written down, the slowest; the others are counted.
            const logged = nowMs - lastLoafLogAt < 1000 ? null : slow.reduce((a, b) => (b.duration > a.duration ? b : a));
            for (const raw of slow) {
              if (raw === logged) continue;
              skippedFrames += 1;
              skippedFramesMs += raw.duration;
            }
            if (logged) {
              const raw = logged;
              const entry = raw as PerformanceEntry & {
                blockingDuration?: number;
                renderStart?: number;
                styleAndLayoutStart?: number;
                scripts?: Array<{
                  duration?: number;
                  sourceURL?: string;
                  sourceFunctionName?: string;
                  invoker?: string;
                }>;
              };
              const scripts = Array.isArray(entry.scripts) ? entry.scripts : [];
              const scriptMs = Math.round(scripts.reduce((sum, s) => sum + (s.duration ?? 0), 0));
              const topScript = scripts.reduce<(typeof scripts)[number] | null>(
                (best, s) => (!best || (s.duration ?? 0) > (best.duration ?? 0) ? s : best),
                null,
              );
              const styleAndLayoutMs =
                typeof entry.styleAndLayoutStart === "number" && entry.styleAndLayoutStart > 0
                  ? Math.max(0, Math.round(entry.startTime + entry.duration - entry.styleAndLayoutStart))
                  : undefined;
              // Before the drawing began: scripts, and what the browser did besides them.
              const beforeRenderMs = entry.renderStart ? Math.max(0, Math.round(entry.renderStart - entry.startTime)) : undefined;
              const renderMs = entry.renderStart && entry.styleAndLayoutStart
                ? Math.max(0, Math.round(entry.styleAndLayoutStart - entry.renderStart)) : undefined;
              lastLoafLogAt = nowMs;
              const details = {
                surface: viewportSurface(),
                duration_ms: Math.round(entry.duration),
                blocking_ms: Math.round(entry.blockingDuration ?? 0),
                script_ms: scriptMs,
                ...(styleAndLayoutMs !== undefined ? { layout_ms: styleAndLayoutMs } : {}),
                ...(beforeRenderMs !== undefined ? { before_render_ms: beforeRenderMs } : {}),
                ...(renderMs !== undefined ? { render_ms: renderMs } : {}),
                page: openPage(),
                ...(lastPress ? { press: lastPress.name, since_press_ms: Math.max(0, Math.round(entry.startTime - lastPress.at)) } : {}),
                ...(skippedFrames ? { skipped: skippedFrames, skipped_ms: Math.round(skippedFramesMs) } : {}),
                ...(topScript?.sourceURL ? { source: shortSourceName(topScript.sourceURL) } : {}),
                ...(topScript?.sourceFunctionName ? { fn: topScript.sourceFunctionName.slice(0, 64) } : {}),
                ...(topScript?.invoker ? { invoker: topScript.invoker.slice(0, 64) } : {}),
              };
              logRendererEvent(
                "warn",
                "perf.loaf",
                `long frame ${details.duration_ms}ms (script=${details.script_ms}ms${styleAndLayoutMs !== undefined ? ` layout=${styleAndLayoutMs}ms` : ""}${details.source ? ` src=${details.source}` : ""}${details.fn ? ` fn=${details.fn}` : ""})`,
                { details },
              );
              recordLensPerfMark("ui_stall", entry.duration, {
                source: viewportSurface(),
                trace_id: mintClientTraceId(),
                details: { entry_name: "long-animation-frame", ...details },
              });
              skippedFrames = 0;
              skippedFramesMs = 0;
            }
          });
          loafObserver.observe({ type: "long-animation-frame", buffered: false });
        }
      }
    } catch {
      loafObserver = null;
    }
  }
  installResizeObserverLoopAttribution();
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
  if (clickListener && typeof document !== "undefined") {
    document.removeEventListener("click", clickListener, { capture: true });
  }
  if (pageHideListener && typeof window !== "undefined") {
    window.removeEventListener("pagehide", pageHideListener);
  }
  if (visibilityListener && typeof document !== "undefined") {
    document.removeEventListener("visibilitychange", visibilityListener);
  }
  paintEpoch += 1;
  if (typingFlushTimer !== null) {
    clearTimeout(typingFlushTimer);
    typingFlushTimer = null;
  }
  typingSamples = [];
  typingContext = null;
  if (longTaskObserver) {
    try {
      longTaskObserver.disconnect();
    } catch {
      // ignore
    }
  }
  pointerListener = null;
  keyListener = null;
  clickListener = null;
  lastPress = null;
  skippedFrames = 0;
  skippedFramesMs = 0;
  pageHideListener = null;
  visibilityListener = null;
  longTaskObserver = null;
  installed = false;
}
