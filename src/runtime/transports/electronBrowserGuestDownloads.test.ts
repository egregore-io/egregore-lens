import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { guardBrowserGuestDownloads, noteTypedAddress, suggestedDownloadName } = require("../../../electron/browserGuestDownloads.cjs");
const { createBrowserGuestHost } = require("../../../electron/browserGuestHost.cjs");
const { attachBrowserGuestNavigationGuards, installBrowserGuestSecurity } = require("../../../electron/browserGuestSecurity.cjs");

function guestSession() {
  return Object.assign(new EventEmitter(), {
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn((_handler: () => boolean) => {}),
  });
}

function download(gesture: boolean, name = "notes.txt", chain = ["https://one.example/notes.txt"]) {
  const item = Object.assign(new EventEmitter(), {
    savePath: "", hasUserGesture: () => gesture, getURLChain: () => chain, getFilename: () => name, getSavePath() { return this.savePath; },
    setSaveDialogOptions: vi.fn(), setSavePath: vi.fn(),
  });
  return item;
}

/** What the session answers to one download of a page: true when it may go on to the Save window. */
function ask(session: EventEmitter, item: ReturnType<typeof download>, page: object) {
  const event = { preventDefault: vi.fn() };
  session.emit("will-download", event, item, page);
  return event.preventDefault.mock.calls.length === 0;
}

describe("downloads of a website in the Browser", () => {
  it("refuses one that nobody pressed for and lets a pressed one go to the system's Save window", () => {
    const session = guestSession();
    guardBrowserGuestDownloads(session, () => "/home/me/Downloads");
    const quiet = download(false);
    expect(ask(session, quiet, {})).toBe(false);
    expect(quiet.setSaveDialogOptions).not.toHaveBeenCalled();
    const pressed = download(true);
    expect(ask(session, pressed, {})).toBe(true);
    expect(pressed.setSavePath).not.toHaveBeenCalled();
    expect(pressed.setSaveDialogOptions).toHaveBeenCalledWith({ defaultPath: path.join("/home/me/Downloads", "notes.txt") });
  });

  it("opens one Save window at a time for a page, and another once it was answered", () => {
    const session = guestSession();
    guardBrowserGuestDownloads(session);
    const page = {};
    const first = download(true);
    expect(ask(session, first, page)).toBe(true);
    expect(ask(session, download(true), page)).toBe(false);
    expect(ask(session, download(true), {})).toBe(true);
    first.savePath = "/home/me/Downloads/notes.txt";
    const second = download(true);
    expect(ask(session, second, page)).toBe(true);
    // The first one ends while the second still asks: that frees nothing.
    first.emit("done");
    expect(ask(session, download(true), page)).toBe(false);
    second.emit("done");
    expect(ask(session, download(true), page)).toBe(true);
  });

  describe("of an address the person gave", () => {
    const FILE = "https://one.example/notes.txt";
    function typedIn() {
      const session = guestSession();
      guardBrowserGuestDownloads(session);
      const window = {};
      const guest = { hostWebContents: window, session };
      const file = (chain = [FILE], page: object = guest) => {
        const item = download(false, "notes.txt", chain);
        const passed = ask(session, item, page);
        item.emit("done");
        return passed;
      };
      return { session, window, guest, file };
    }

    it("lets exactly one through, also after a redirect", () => {
      const { window, guest, file } = typedIn();
      expect(noteTypedAddress(window, { url: `${FILE}#part`, guest })).toBe(true);
      expect(file([FILE, "https://files.example/x"])).toBe(true);
      expect(file()).toBe(false);
    });

    it("refuses another address, one that only ends there, and another page", () => {
      const { window, guest, file } = typedIn();
      noteTypedAddress(window, { url: FILE, guest });
      expect(file(["https://one.example/other.bin"])).toBe(false);
      expect(file(["https://one.example/other.bin", FILE])).toBe(false);
      expect(file([FILE], { ...guest })).toBe(false);
      expect(file()).toBe(true);
    });

    it("forgets it after ten seconds", () => {
      vi.useFakeTimers();
      try {
        const { window, guest, file } = typedIn();
        noteTypedAddress(window, { url: FILE, guest });
        vi.advanceTimersByTime(10_000);
        expect(file()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it("believes only the window that hosts the page", () => {
      const { session, guest, file } = typedIn();
      const other = {};
      expect(noteTypedAddress(other, { url: FILE, guest })).toBe(false);
      expect(noteTypedAddress(guest, { url: FILE, guest })).toBe(false);
      // Said before a webview is there: the window that hosts it later must be the one that said it.
      expect(noteTypedAddress(other, { url: FILE, guestSession: session })).toBe(true);
      expect(file()).toBe(false);
    });

    it("counts for the page that is mounted for it, in that site's session only", () => {
      const { session, window, guest, file } = typedIn();
      noteTypedAddress(window, { url: FILE, guestSession: session });
      expect(file([FILE], { ...guest, session: {} })).toBe(false);
      expect(file()).toBe(true);
    });

    it("takes web addresses only", () => {
      const { window, guest } = typedIn();
      for (const url of ["blob:https://one.example/1", "data:text/plain,x", "", undefined]) {
        expect(noteTypedAddress(window, { url, guest })).toBe(false);
      }
    });
  });

  it("listens once to a session, however often it is handed over", () => {
    const session = guestSession();
    guardBrowserGuestDownloads(session);
    guardBrowserGuestDownloads(session);
    expect(session.listenerCount("will-download")).toBe(1);
  });

  it.each([
    ["../../.bashrc", "bashrc"], ["C:\\Windows\\run.exe", "run.exe"], ["a\u0000b\n\u202Egnp.exe", "abgnp.exe"],
    ["  .hidden ", "hidden"], ["", "download"], ["..", "download"], ["Ausgabe (1).pdf", "Ausgabe (1).pdf"],
  ])("suggests %j as %j", (name, shown) => expect(suggestedDownloadName(name)).toBe(shown));

  it("keeps the ending of a very long name", () => {
    const shown = suggestedDownloadName(`${"é".repeat(400)}.pdf`);
    expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(200);
    expect(shown.endsWith(".pdf")).toBe(true);
  });

  it("guards the common session and the one of each site, and refuses devices in both", () => {
    const sessions = new Map<string, ReturnType<typeof guestSession>>();
    const electronSession = { fromPartition: (name: string) => {
      if (!sessions.has(name)) sessions.set(name, guestSession());
      return sessions.get(name)!;
    } };
    installBrowserGuestSecurity({ webContents: { on() {} } }, electronSession);
    createBrowserGuestHost({ electronSession }).resolveGuest({
      guest: { source: { kind: "url", url: "https://one.example/" }, allowlistScope: "browser:url" },
    });
    expect(sessions.size).toBe(2);
    for (const session of sessions.values()) {
      expect(ask(session, download(false), {})).toBe(false);
      expect(session.setDevicePermissionHandler.mock.calls[0]![0]()).toBe(false);
    }
  });

  it("lets no page inside the Browser attach a webview of its own", () => {
    const guest = new EventEmitter();
    attachBrowserGuestNavigationGuards(guest);
    const event = { preventDefault: vi.fn() };
    guest.emit("will-attach-webview", event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });
});
