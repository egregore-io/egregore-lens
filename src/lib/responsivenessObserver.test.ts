// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import * as perfMarks from "./perfMarks";
import { getLensPerfMarks, resetLensPerfMarksForTest } from "./perfMarks";
import {
  flushTypingSummary,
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
    expect(typeof marks[0]!.details?.queue_wait_ms).toBe("number");
    expect(typeof marks[0]!.details?.handler_to_paint_ms).toBe("number");
    expect(marks[1]!.details?.trigger).toBe("keydown");
  });

  it("summarizes all keys in text fields from event.timeStamp with queue wait separate and zero key text", () => {
    let clock = 100;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      clock += 4;
      cb(clock);
      return 1;
    });
    installResponsivenessObserver();

    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    try {
      for (const [key, queueDelay] of [
        ["s", 20],
        ["e", 5],
        ["c", 60],
        ["r", 10],
      ] as const) {
        const event = new KeyboardEvent("keydown", { key, bubbles: true });
        Object.defineProperty(event, "timeStamp", { value: clock });
        clock += queueDelay;
        textarea.dispatchEvent(event);
      }
      // Must NOT emit one mark per letter.
      expect(getLensPerfMarks().filter((m) => m.kind === "interaction_paint")).toHaveLength(0);

      flushTypingSummary();
      const marks = getLensPerfMarks().filter((m) => m.kind === "interaction_paint");
      expect(marks).toHaveLength(1);
      const summary = marks[0]!;
      expect(summary.details?.trigger).toBe("typing_summary");
      expect(summary.details?.count).toBe(4);
      expect(summary.details?.queue_wait_max_ms).toBe(60);
      expect(summary.details?.max_ms).toBe(68);
      expect(summary.details?.over_16_count).toBe(3);
      expect(summary.details?.over_50_count).toBe(1);
      expect(summary.details?.field_kind).toBe("other-text-field");
      expect(summary.details?.text_len_step).toBe(0);
      expect(summary.details?.picker_open).toBe(false);
      expect(summary.details?.visible_chats).toBe(0);
      const serialized = JSON.stringify(summary);
      expect(serialized).not.toContain('"s"');
      expect(serialized).not.toContain('"e"');
      expect(serialized).not.toContain('"c"');
      expect(serialized).not.toContain('"r"');
    } finally {
      textarea.remove();
    }
  });

  it("buckets typing summaries by fixed field kind, length step, picker state, and visible chats without leaking text", () => {
    let clock = 100;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      clock += 3;
      cb(clock);
      return 1;
    });
    installResponsivenessObserver();

    const chatPane = document.createElement("div");
    chatPane.setAttribute("data-lens-pane", "chat");
    const composerChrome = document.createElement("div");
    composerChrome.className = "lens-composer-chrome";
    const composer = document.createElement("textarea");
    composer.className = "lens-composer-input";
    composer.value = "x".repeat(1200);
    composerChrome.appendChild(composer);
    chatPane.appendChild(composerChrome);
    const hiddenChat = document.createElement("div");
    hiddenChat.setAttribute("data-lens-pane", "chat");
    hiddenChat.setAttribute("hidden", "");

    const commentWrap = document.createElement("div");
    commentWrap.className = "lens-comments-mention-field";
    const commentBox = document.createElement("textarea");
    commentBox.value = "secret private comment text".repeat(10);
    const listbox = document.createElement("div");
    listbox.setAttribute("role", "listbox");
    commentWrap.appendChild(commentBox);
    commentWrap.appendChild(listbox);

    document.body.appendChild(chatPane);
    document.body.appendChild(hiddenChat);
    document.body.appendChild(commentWrap);
    try {
      const ev1 = new KeyboardEvent("keydown", { key: "a", bubbles: true });
      Object.defineProperty(ev1, "timeStamp", { value: clock });
      composer.dispatchEvent(ev1);

      const ev2 = new KeyboardEvent("keydown", { key: "b", bubbles: true });
      Object.defineProperty(ev2, "timeStamp", { value: clock });
      commentBox.dispatchEvent(ev2);

      flushTypingSummary();
      const marks = getLensPerfMarks().filter((m) => m.kind === "interaction_paint");
      expect(marks).toHaveLength(2);
      expect(marks[0]!.details).toMatchObject({
        field_kind: "composer",
        text_len_step: 1000,
        picker_open: false,
        visible_chats: 1,
      });
      expect(marks[1]!.details).toMatchObject({
        field_kind: "comment-field",
        text_len_step: 100,
        picker_open: true,
        visible_chats: 1,
      });
      expect(JSON.stringify(marks)).not.toContain("secret private comment");
    } finally {
      chatPane.remove();
      hiddenChat.remove();
      commentWrap.remove();
    }
  });

  it("prioritizes ticket fields over mention wrappers, matches real settings pages, and detects portalled slash menus", () => {
    let clock = 100;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      clock += 2;
      cb(clock);
      return 1;
    });
    installResponsivenessObserver();

    // Ticket title and body wrapped inside .lens-comments-mention-field (TaskTextField -> MentionField).
    const titleWrap = document.createElement("div");
    titleWrap.className = "lens-comments-mention-field";
    const titleField = document.createElement("textarea");
    titleField.className = "lens-task-title-field";
    titleWrap.appendChild(titleField);

    const bodyWrap = document.createElement("div");
    bodyWrap.className = "lens-comments-mention-field";
    const bodyField = document.createElement("textarea");
    bodyField.className = "lens-task-text-field";
    bodyWrap.appendChild(bodyField);

    // Real settings page wrapper with a profile text input.
    const settingsPage = document.createElement("div");
    settingsPage.className = "lens-settings-page lens-page-root";
    const settingsMain = document.createElement("main");
    settingsMain.className = "lens-settings-main";
    const profileInput = document.createElement("input");
    profileInput.type = "text";
    profileInput.className = "lens-yp-name-input";
    settingsMain.appendChild(profileInput);
    settingsPage.appendChild(settingsMain);

    // Desktop composer textarea outside .lens-composer-chrome with portalled slash command menu.
    const desktopComposer = document.createElement("textarea");
    desktopComposer.className = "lens-composer-input";
    desktopComposer.setAttribute("data-command-menu-open", "true");
    const portalMenu = document.createElement("div");
    portalMenu.setAttribute("data-testid", "composer-command-menu");

    document.body.append(titleWrap, bodyWrap, settingsPage, desktopComposer, portalMenu);
    try {
      for (const el of [titleField, bodyField, profileInput, desktopComposer]) {
        const ev = new KeyboardEvent("keydown", { key: "x", bubbles: true });
        Object.defineProperty(ev, "timeStamp", { value: clock });
        el.dispatchEvent(ev);
      }
      flushTypingSummary();
      const marks = getLensPerfMarks().filter((m) => m.kind === "interaction_paint");
      expect(marks.map((m) => m.details?.field_kind)).toEqual([
        "ticket-title",
        "ticket-field",
        "settings-field",
        "composer",
      ]);
      expect(marks[3]!.details?.picker_open).toBe(true);
    } finally {
      titleWrap.remove();
      bodyWrap.remove();
      settingsPage.remove();
      desktopComposer.remove();
      portalMenu.remove();
    }
  });

  it("drops pending paint callbacks across hide/pagehide/reset and flushes marks immediately on hide", () => {
    let clock = 100;
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    const flushSpy = vi.spyOn(perfMarks, "flushLensPerfMarks").mockResolvedValue(undefined);
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    installResponsivenessObserver();

    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    try {
      // Keydown -> first frame queued -> tab hides for 60s -> visible -> second frame fires.
      const preHideEvent = new KeyboardEvent("keydown", { key: "a", bubbles: true });
      Object.defineProperty(preHideEvent, "timeStamp", { value: clock });
      textarea.dispatchEvent(preHideEvent);
      expect(rafQueue).toHaveLength(1);
      const firstFrame = rafQueue.shift()!;
      firstFrame(clock + 4);
      expect(rafQueue).toHaveLength(1);

      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      expect(flushSpy).toHaveBeenCalledTimes(1);

      clock += 60_000;
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      const staleSecondFrame = rafQueue.shift()!;
      staleSecondFrame(clock);

      // Normal 10 ms keystroke after returning.
      const normalEvent = new KeyboardEvent("keydown", { key: "b", bubbles: true });
      Object.defineProperty(normalEvent, "timeStamp", { value: clock });
      textarea.dispatchEvent(normalEvent);
      const normalFirst = rafQueue.shift()!;
      clock += 5;
      normalFirst(clock);
      const normalSecond = rafQueue.shift()!;
      clock += 5;
      normalSecond(clock);

      flushTypingSummary();
      const marks = getLensPerfMarks().filter((m) => m.kind === "interaction_paint");
      expect(marks).toHaveLength(1);
      expect(marks[0]!.details?.count).toBe(1);
      expect(marks[0]!.details?.max_ms).toBe(10);
      expect(marks[0]!.details?.over_50_count).toBe(0);
    } finally {
      textarea.remove();
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
    }
  });

  it("includes queue wait from event.timeStamp on clicks", () => {
    let clock = 500;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      clock += 3;
      cb(clock);
      return 1;
    });
    installResponsivenessObserver();

    const btn = document.createElement("button");
    document.body.appendChild(btn);
    try {
      const event = new Event("pointerdown", { bubbles: true });
      Object.defineProperty(event, "timeStamp", { value: 300 });
      btn.dispatchEvent(event);
      const [mark] = getLensPerfMarks().filter((m) => m.kind === "interaction_paint");
      expect(mark!.duration_ms).toBe(206);
      expect(mark!.details?.queue_wait_ms).toBe(200);
      expect(mark!.details?.handler_to_paint_ms).toBe(6);
    } finally {
      btn.remove();
    }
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

  it("writes down a slow page switch with both pages, and nothing for a quick one", () => {
    let clock = 1000;
    let frames: FrameRequestCallback[] = [];
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => frames.push(cb));
    const frame = (ms: number) => { clock += ms; const now = frames; frames = []; for (const cb of now) cb(clock); };
    installResponsivenessObserver();
    document.body.innerHTML = `<div data-region="main"><div data-surface-kind="projects-dashboard"><div id="project-dashboard-panel" aria-labelledby="project-dashboard-tab-tickets"></div></div></div><button role="tab">Private title</button>`;
    const panel = document.getElementById("project-dashboard-panel")!;
    const open = (page: string, ms: number) => {
      const click = new Event("click", { bubbles: true });
      Object.defineProperty(click, "timeStamp", { value: clock });
      document.querySelector("button")!.dispatchEvent(click);
      panel.setAttribute("aria-labelledby", `project-dashboard-tab-${page}`);
      frame(ms);
      for (let i = 0; i < 4; i += 1) frame(8);
    };
    open("overview", 8);
    expect(getLensPerfMarks().filter((m) => m.kind === "pane_first_paint")).toHaveLength(0);
    open("mockups", 180);
    document.body.innerHTML = "";
    const marks = getLensPerfMarks().filter((m) => m.kind === "pane_first_paint");
    expect(marks).toHaveLength(1);
    expect(marks[0]!.details).toMatchObject({
      pane: "projects-dashboard/mockups", from: "projects-dashboard/overview", press: "tab", changed_ms: 180, longest_frame_ms: 180,
    });
    expect(JSON.stringify(marks)).not.toContain("Private");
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
