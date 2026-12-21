import { useEffect, useRef } from "react";
import { useLayoutPort } from "@/stores/workbench/layout";
import { useChatPort } from "@/stores/session/sessions";
import type { ChatPort } from "@/ports";

// Dev-only inspector. Periodically snapshots layout state (CSS vars,
// React context flags, DOM rects of key panels and header sections) and
// POSTs to the vite plugin at /__inspect/state. External clients curl
// /__inspect/state to read the latest snapshot.
//
// Selectors are intentionally hard-coded against the current Shell layout —
// when the layout shape changes, update both this component and whatever
// the host is reading.

const INTERVAL_MS = 250;
const devEvents = ((window as typeof window & {
  __lensDevEvents?: Array<{
    ts: number;
    level: string;
    message: string;
    stack?: string | null;
    details?: unknown;
  }>;
  __lensDevTrace?: (level: string, message: string, details?: unknown) => void;
}).__lensDevEvents ??= []);

function pushDevEvent(
  level: string,
  message: string,
  stack?: string | null,
  details?: unknown,
) {
  devEvents.push({
    ts: Date.now(),
    level,
    message,
    stack: stack ?? null,
    details,
  });
  if (devEvents.length > 30) devEvents.splice(0, devEvents.length - 30);
}

const devWindow = window as typeof window & {
  __lensDevErrorHooks?: boolean;
  __lensDevTrace?: (level: string, message: string, details?: unknown) => void;
  __lensWorkspaceDebug?: unknown;
};

devWindow.__lensDevTrace = (level, message, details) => {
  pushDevEvent(level, message, null, details);
};

if (!devWindow.__lensDevErrorHooks) {
  devWindow.__lensDevErrorHooks = true;
  window.addEventListener("error", (event) => {
    pushDevEvent(
      "error",
      event.message || String(event.error ?? "window error"),
      event.error instanceof Error ? event.error.stack : null,
    );
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    pushDevEvent(
      "unhandledrejection",
      reason instanceof Error ? reason.message : String(reason),
      reason instanceof Error ? reason.stack : null,
    );
  });
  const originalError = console.error.bind(console);
  const originalWarn = console.warn.bind(console);
  console.error = (...args: unknown[]) => {
    const firstError = args.find((arg): arg is Error => arg instanceof Error);
    pushDevEvent(
      "console.error",
      args.map(formatConsoleArg).join(" "),
      firstError?.stack,
    );
    originalError(...args);
  };
  console.warn = (...args: unknown[]) => {
    const firstError = args.find((arg): arg is Error => arg instanceof Error);
    pushDevEvent(
      "console.warn",
      args.map(formatConsoleArg).join(" "),
      firstError?.stack,
    );
    originalWarn(...args);
  };
}

export function DevInspector() {
  const layout = useLayoutPort();
  const railOpen = layout.state.regions.left.mode === "open";
  const sideOpen = layout.state.regions.right.mode === "open";
  const dockOpen = layout.state.regions.bottom.mode === "open";
  const maximized = layout.state.maximized?.regionId ?? null;
  const chat = useChatPort();
  const chatRef = useRef(chat);
  chatRef.current = chat;

  useEffect(() => {
    let cancelled = false;

    const snapshot = () => {
      const root = document.documentElement;
      const rs = getComputedStyle(root);

      const cssVars = {
        "--rail-width": root.style.getPropertyValue("--rail-width"),
        "--rail-width-stable": root.style.getPropertyValue("--rail-width-stable"),
        "--side-width": root.style.getPropertyValue("--side-width"),
        "--side-width-stable": root.style.getPropertyValue("--side-width-stable"),
        "--lens-bg-primary": rs.getPropertyValue("--lens-bg-primary").trim(),
        "--lens-bg-secondary": rs.getPropertyValue("--lens-bg-secondary").trim(),
        "--lens-surface-panel": rs.getPropertyValue("--lens-surface-panel").trim(),
      };

      const rect = (sel: string) => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
          bg: cs.backgroundColor,
        };
      };

      // AppHeader is now an absolute-positioned overlay inside the layout
      // area; we match it by its h-9 + absolute classes. Inside it the
      // first <div> is the rail-control cluster, the second is the title.
      const headerSelector = "div.absolute.h-9";
      const railControl = `${headerSelector} > div:nth-child(1)`;
      const titleSection = `${headerSelector} > div:nth-child(2)`;

      // revision 4 marks each panel element with `data-panel`. We grab them in
      // document order under the outer group and label by the layout's
      // known shape: rail | content (where content holds chat + side + dock).
      const allPanels = Array.from(
        document.querySelectorAll("[data-group][id='group:generalist/root'] > [data-panel]"),
      );
      const railPanelEl = allPanels[0] as HTMLElement | undefined;
      const contentPanelEl = allPanels[1] as HTMLElement | undefined;
      const elRect = (el: HTMLElement | undefined) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
          bg: cs.backgroundColor,
        };
      };

      // What does elementFromPoint see at each header button's center?
      // If something's blocking clicks (a maximized panel painted on top
      // of the header, etc.), we'll see a non-button element here.
      const probe = (sel: string): string | null => {
        const el = document.querySelector(sel) as HTMLElement | null;
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width === 0) return null;
        const cx = r.x + r.width / 2;
        const cy = r.y + r.height / 2;
        const hit = document.elementFromPoint(cx, cy) as HTMLElement | null;
        if (!hit) return "no-hit";
        // Walk up to find the closest interactive ancestor or the panel
        // boundary so the report reads cleanly.
        const tag = hit.tagName.toLowerCase();
        const titleAttr = hit.getAttribute("title") ?? hit.closest("[title]")?.getAttribute("title");
        const slot = hit.closest("[data-slot]")?.getAttribute("data-slot");
        return `${tag}${titleAttr ? ` title="${titleAttr}"` : ""}${slot ? ` slot=${slot}` : ""}`;
      };

      // Inspect the first resize handle so we can see its actual classes
      // and computed bg — confirms whether hover:bg-ring etc. is still
      // sneaking in via HMR cache or some default.
      const handleEl = document.querySelector(
        "[data-slot='resizable-handle']",
      ) as HTMLElement | null;
      const handleInfo = handleEl
        ? {
            className: handleEl.className,
            bg: getComputedStyle(handleEl).backgroundColor,
            dataSeparator: handleEl.getAttribute("data-separator"),
          }
        : null;

      // Dump everything that looks like a scrollbar in the rail so we can
      // tell whether the user is seeing two Radix scrollbars, a Radix +
      // a native one, or some other element entirely.
      const railRoot = document.querySelector(
        "[id='panel:generalist/root/0']",
      );
      const railText = railRoot?.textContent?.replace(/\s+/g, " ").trim() ?? null;
      const contentText =
        contentPanelEl?.textContent?.replace(/\s+/g, " ").trim() ?? null;
      const bodyText = document.body.textContent?.replace(/\s+/g, " ").trim() ?? null;
      const composerFields = Array.from(
        document.querySelectorAll("textarea, input"),
      ).map((el) => {
        const field = el as HTMLTextAreaElement | HTMLInputElement;
        const r = field.getBoundingClientRect();
        return {
          tag: field.tagName.toLowerCase(),
          value: field.value,
          placeholder: field.placeholder,
          disabled: field.disabled,
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      });
      const likelyAuxText = Array.from(document.querySelectorAll("button, div"))
        .map((el) => (el.textContent ?? "").replace(/\s+/g, " ").trim())
        .filter((text) =>
          /\b(working|queued|terminal|stop|send|thinking|processing)\b/i.test(text),
        )
        .slice(0, 20);
      const scrollEls = railRoot
        ? Array.from(
            railRoot.querySelectorAll(
              "[data-slot^='scroll-area'], [data-radix-scroll-area-viewport], [data-radix-scroll-area-thumb], [role='scrollbar']",
            ),
          ).map((el) => {
            const e = el as HTMLElement;
            const r = e.getBoundingClientRect();
            const cs = getComputedStyle(e);
            return {
              tag: e.tagName.toLowerCase(),
              slot: e.getAttribute("data-slot") ?? null,
              radixViewport: e.hasAttribute("data-radix-scroll-area-viewport"),
              orientation: e.getAttribute("data-orientation"),
              x: Math.round(r.x),
              y: Math.round(r.y),
              w: Math.round(r.width),
              h: Math.round(r.height),
              bg: cs.backgroundColor,
              overflowY: cs.overflowY,
            };
          })
        : null;

      const data = {
        viewport: { w: window.innerWidth, h: window.innerHeight },
        runtime: {
          href: window.location.href,
          userAgent: navigator.userAgent,
          hasTauriInternals: "__TAURI_INTERNALS__" in window,
          hasTauriInvoke:
            typeof (window as typeof window & { __TAURI_INTERNALS__?: { invoke?: unknown } })
              .__TAURI_INTERNALS__?.invoke === "function",
          workspaceDebug: devWindow.__lensWorkspaceDebug ?? null,
          recentEvents: devEvents.slice(-12),
        },
        flags: { railOpen, sideOpen, dockOpen, maximized },
        workspace: workspaceSnapshot(chatRef.current),
        cssVars,
        rects: {
          appHeader: rect(headerSelector),
          railControl: rect(railControl),
          titleSection: rect(titleSection),
          railPanel: elRect(railPanelEl),
          contentColumn: elRect(contentPanelEl),
        },
        clickProbe: {
          railToggle: probe('[aria-label="Hide sidebar"], [aria-label="Show sidebar"]'),
          terminalToggle: probe('[title^="Hide terminal"], [title^="Open terminal"]'),
          modelChip: probe('button[title*="model" i], button[title*="active model" i]'),
          conversationMenu: probe('button[title="Conversation menu"]'),
        },
        handle: handleInfo,
        railText: railText ? railText.slice(0, 3000) : null,
        contentText: contentText ? contentText.slice(-5000) : null,
        bodyText: bodyText ? bodyText.slice(-5000) : null,
        composerFields,
        likelyAuxText,
        railScroll: scrollEls,
      };

      fetch("/__inspect/state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(data),
      }).catch(() => {
        /* dev plugin not loaded — silent */
      });
    };

    snapshot();
    const id = window.setInterval(() => {
      if (!cancelled) snapshot();
    }, INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [railOpen, sideOpen, dockOpen, maximized]);

  return null;
}

function formatConsoleArg(arg: unknown): string {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

function workspaceSnapshot(chat: ChatPort) {
  return {
    ready: chat.ready,
    bootError: chat.bootError,
    sessionId: chat.sessionId,
    inFlight: chat.inFlight,
    pending: chat.pendingMessages.map((message) => ({
      id: message.id,
      content: message.content.slice(0, 240),
    })),
    messageCount: chat.messages.length,
    lastMessages: chat.messages.slice(-4).map((message) => ({
      id: message.id,
      role: message.role,
      timestamp: message.timestamp,
      content: message.content.slice(0, 500),
    })),
    streamCount: chat.rows.length,
    toolCallCount: chat.toolCalls.length,
    runningToolCalls: chat.toolCalls
      .filter((call) => call.status === "running")
      .map((call) => ({
        id: call.id,
        name: call.name,
        taskId: call.taskId,
        sessionId: call.sessionId,
        params: call.params,
        timestamp: call.timestamp,
      })),
    activeProfile: chat.activeProfile
      ? {
          id: chat.activeProfile.profile_id,
          name: chat.activeProfile.bundle.name,
          provider: chat.activeProfile.bundle.provider,
          callMode: chat.activeProfile.bundle.call_mode,
        }
      : null,
  };
}
