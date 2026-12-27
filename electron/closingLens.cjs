"use strict";

// The packaged Lens runs once per profile: two processes on one profile lose what
// the windows keep in it. It holds Electron's lock from its start until it exits.
// Closing takes as long as its Nexus needs, unseen: a mark in the profile tells
// a Lens that is started meanwhile to wait. Without a held lock the mark means nothing.
const fs = require("node:fs");
const path = require("node:path");

const AGAIN_MS = 50;
const SIGN_MS = 2_000;
const MOST_MS = 12_000;

function profileOf(app) {
  const mark = path.join(app.getPath("userData"), "lens-closing");
  return {
    /** "ours" for as long as Lens runs, or whose it is: a Lens that is "open" or one that is "closing". */
    take() {
      if (!app.requestSingleInstanceLock()) return fs.existsSync(mark) ? "closing" : "open";
      fs.rmSync(mark, { force: true });
      return "ours";
    },
    markClosing() {
      try {
        fs.writeFileSync(mark, "");
      } catch {
        // A new Lens then takes this one for open, and ends.
      }
    },
  };
}

/** Starts when the profile is ours, waits for a closing Lens, and ends beside an open one, which comes forward. */
async function startWhenAlone({ app, profile, dialog, start, now = Date.now, wait = (ms) => new Promise((done) => setTimeout(done, ms)) }) {
  const ask = (options) => dialog.showMessageBox({ type: "info", title: "Egregore Lens", ...options });
  for (;;) {
    const began = now();
    const sign = new AbortController();
    let shown = false;
    let cancelled = false;
    let place = profile.take();
    while (place === "closing" && !cancelled && now() - began < MOST_MS) {
      if (!shown && now() - began >= SIGN_MS) {
        shown = true;
        void ask({ message: "Lens is starting.", detail: "The Lens you closed is still ending.", buttons: ["Cancel"], signal: sign.signal })
          .then(() => { cancelled = !sign.signal.aborted; }, () => {});
      }
      await wait(AGAIN_MS);
      place = profile.take();
    }
    sign.abort();
    if (cancelled || place === "open") return app.exit(0);
    if (place === "ours") return start();
    const { response } = await ask({ message: "Lens is still closing.", detail: "The Lens you closed has not ended yet. Lens starts when it has.",
      buttons: ["Try again", "Cancel"], defaultId: 0, cancelId: 1 });
    if (response !== 0) return app.exit(0);
  }
}

/** Somebody started Lens again: the window it opened first comes forward. */
function comeForward(windows) {
  const [win] = [...windows].sort((a, b) => a.id - b.id);
  if (win?.isMinimized()) win.restore();
  win?.show();
  win?.focus();
}

/** The mark first: whoever starts from here on waits. Then the windows go at once. */
function closeUnseen(profile, windows) {
  profile?.markClosing();
  for (const win of windows) {
    try {
      win.hide?.();
      win.close?.();
    } catch {
      // A window that is gone already.
    }
  }
}

module.exports = { closeUnseen, comeForward, profileOf, startWhenAlone };
