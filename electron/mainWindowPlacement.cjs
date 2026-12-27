const fs = require("node:fs");
const path = require("node:path");

function valid(rect) {
  return rect && [rect.x, rect.y, rect.width, rect.height].every(Number.isSafeInteger)
    && rect.width > 0 && rect.height > 0;
}

function overlap(a, b) {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width >= 100 && height >= 80 ? width * height : 0;
}

// Electron's screen and window coordinates are both in device-independent pixels.
function placement(areas, active, saved) {
  let area = active;
  let best = 0;
  if (valid(saved?.bounds) && typeof saved.maximized === "boolean") {
    for (const candidate of areas) {
      const visible = overlap(saved.bounds, candidate);
      if (visible > best) {
        best = visible;
        area = candidate;
      }
    }
  }
  const minWidth = Math.min(800, area.width);
  const minHeight = Math.min(600, area.height);
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const last = best ? saved.bounds : null;
  const width = clamp(last?.width ?? Math.round(area.width * .82), minWidth, area.width);
  const height = clamp(last?.height ?? Math.round(area.height * .84), minHeight, area.height);
  const x = last ? clamp(last.x, area.x, area.x + area.width - width)
    : area.x + Math.round((area.width - width) / 2);
  const y = last ? clamp(last.y, area.y, area.y + area.height - height)
    : area.y + Math.round((area.height - height) / 2);
  return { area, options: { x, y, width, height, minWidth, minHeight, show: false },
    maximized: last ? saved.maximized : true };
}

function mainWindowPlacement(app, screen, platform = process.platform) {
  const file = path.join(app.getPath("userData"), "lens-main-window.json");
  let saved;
  try {
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // Missing or unreadable preferences use the first-start placement.
  }
  const areas = screen.getAllDisplays().map(display => display.workArea);
  let active;
  try {
    active = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  } catch {
    // A compositor can withhold the pointer position.
    active = screen.getPrimaryDisplay().workArea;
  }
  const { options, area, maximized } = placement(areas, active, saved);
  // On X11 the window manager may miss a pre-map maximize request. Size
  // the first surface to the work area even before the WM acknowledges it.
  const cover = maximized && platform === "linux";
  return {
    options: cover ? { ...options, ...area } : options,
    attach(win) {
      const { x, y, width, height } = options;
      let normalBounds = { x, y, width, height };
      let restore = cover ? normalBounds : null;
      function restoreNormalBounds() {
        const normal = restore;
        restore = null;
        // Let the compositor finish restoring its initial work-area bounds.
        setImmediate(() => {
          if (!win.isDestroyed() && !win.isMaximized() && !win.isMinimized()) win.setBounds(normal);
        });
      }
      win.once("ready-to-show", () => {
        if (win.isDestroyed()) return;
        win.show();
        if (restore) {
          if (!win.isMaximized()) win.maximize();
          win.once("unmaximize", restoreNormalBounds);
        }
        win.focus();
      });
      // Minimized windows can report neither their maximize state nor a usable size.
      let last;
      function remember() {
        if (win.isDestroyed() || win.isMinimized() || win.isFullScreen()) return;
        const maximized = !!restore || win.isMaximized();
        // Some Linux WMs report the work area as the normal bounds, even
        // on a resize just before Electron receives the maximize event.
        if (platform === "linux" && maximized) {
          last = { bounds: normalBounds, maximized };
          return;
        }
        const bounds = win.getNormalBounds();
        if (!valid(bounds)) return;
        if (platform === "linux" && !areas.some(area =>
          bounds.width === area.width && bounds.height === area.height)) {
          normalBounds = bounds;
        }
        last = { bounds, maximized };
      }
      for (const event of ["show", "move", "resize", "maximize", "unmaximize", "restore"]) {
        win.on(event, remember);
      }
      // Set the native state on the black window before the renderer loads.
      // Waiting until ready-to-show would let the opening measure a small viewport.
      if (maximized) win.maximize();
      win.on("close", () => {
        remember();
        if (!last) return;
        try {
          const temp = file + "." + process.pid + ".tmp";
          fs.writeFileSync(temp, JSON.stringify(last), { mode: 0o600 });
          fs.renameSync(temp, file);
        } catch (error) {
          console.warn("Lens could not save the main window position", error.message);
        }
      });
    },
  };
}

module.exports = { mainWindowPlacement, placement };
