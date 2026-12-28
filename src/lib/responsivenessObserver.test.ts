// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLensPerfMarks, resetLensPerfMarksForTest } from "./perfMarks";
import {
  installResponsivenessObserver,
  recordHistoryLoad,
  recordLifecycleReady,
  recordPaneFirstPaint,
  resetResponsivenessObserverForTest,
} from "./responsivenessObserver";

describe("responsivenessObserver", () => {
  afterEach(() => {
    resetResponsivenessObserverForTest();
    resetLensPerfMarksForTest();
    vi.restoreAllMocks();
  });

  it("captures interactive click and keydown to paint marks with trace_id", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now() + 12);
      return 1;
    });
    installResponsivenessObserver();

    const btn = document.createElement("button");
    btn.textContent = "Send";
    document.body.appendChild(btn);
    try {
      btn.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      btn.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    } finally {
      btn.remove();
    }

    const marks = getLensPerfMarks().filter((m) => m.kind === "interaction_paint");
    expect(marks).toHaveLength(2);
    expect(marks[0]!.trace_id).toMatch(/^tr_/);
    expect(marks[0]!.details?.trigger).toBe("click");
    expect(marks[1]!.details?.trigger).toBe("keydown");
  });

  it("names the kind of control that was pressed, never its label", () => {
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => { cb(performance.now()); return 1; });
    installResponsivenessObserver();
    const host = document.body.appendChild(document.createElement("div"));
    host.innerHTML = '<button class="lens-composer-control" title="secret">secret</button>' +
      '<button data-frame-action="expand">secret</button><button data-frame-action="secret">secret</button>';
    try {
      for (const button of host.children) button.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    } finally {
      host.remove();
    }
    const marks = getLensPerfMarks().filter((mark) => mark.kind === "interaction_paint");
    expect(marks.map((mark) => mark.details?.control)).toEqual(["composer-control", "pane-expand", undefined]);
    expect(JSON.stringify(marks)).not.toContain("secret");
  });

  it("records pane_first_paint, history_load, and lifecycle_ready marks with trace_id", () => {
    recordPaneFirstPaint("board", 120, { trace_id: "tr_pane_1" });
    recordHistoryLoad(210, { trace_id: "tr_hist_1", session_id: "s_1", rows: 50 });
    recordLifecycleReady("resume", 850, { trace_id: "tr_life_1", agent: "scout", harness: "claude" });

    const marks = getLensPerfMarks();
    expect(marks.map((m) => m.kind)).toEqual(["pane_first_paint", "history_load", "lifecycle_ready"]);
    expect(marks[0]!.trace_id).toBe("tr_pane_1");
    expect(marks[1]!.session_id).toBe("s_1");
    expect(marks[2]!.agent).toBe("scout");
  });

  it("never leaks raw DOM ids or arbitrary classes into ui_stall ResizeObserver culprits", () => {
    const origRO = window.ResizeObserver;
    class FakeRO {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        this.cb([{ target } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    }
    window.ResizeObserver = FakeRO as unknown as typeof ResizeObserver;
    installResponsivenessObserver();
    const secretEl = document.createElement("textarea");
    secretEl.id = "private-draft-title";
    secretEl.className = "user-secret-class lens-composer-input";
    secretEl.setAttribute("data-region", "main");
    secretEl.setAttribute("data-lens-pane", "secret-pane");
    document.body.appendChild(secretEl);
    try {
      const ro = new window.ResizeObserver(() => {});
      ro.observe(secretEl);
      window.dispatchEvent(
        new ErrorEvent("error", {
          message: "ResizeObserver loop completed with undelivered notifications.",
        }),
      );
      const stall = getLensPerfMarks().find(
        (m) => m.kind === "ui_stall" && m.details?.entry_name === "resize_observer_loop",
      );
      expect(stall).toBeDefined();
      const serialized = JSON.stringify(stall);
      expect(serialized).toContain("textarea.lens-composer-input[region=main]");
      expect(serialized).not.toContain("private-draft-title");
      expect(serialized).not.toContain("user-secret-class");
      expect(serialized).not.toContain("secret-pane");
    } finally {
      secretEl.remove();
      window.ResizeObserver = origRO;
    }
  });
});
