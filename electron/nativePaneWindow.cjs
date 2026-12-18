// Payload checks for OS pop-out windows (T-1806, re-ported from T-910 story 4,
// c91577e42). Restored from Gate W (5e2386265: plain-JSON state transfer, bounded
// sizes, exact ids) and extended from one pane per window to tabs moving between
// full workbench windows.
// Nothing a renderer sends is trusted: every transfer is plain JSON, bounded,
// and names its window by an exact id.

const MAX_TAB_BYTES = 262144;
const MAX_BATCH_TABS = 24;
const MAX_SNAPSHOT_BYTES = 1048576;
const MAX_SNAPSHOT_SURFACES = 200;
const MAX_LAYOUT_BYTES = 2097152;
const WINDOW_ID_PATTERN = /^(?:main|popout-[A-Za-z0-9-]{1,96})$/;

function validatePlainJson(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Window transfer numbers must be finite.");
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(validatePlainJson);
    return;
  }
  if (typeof value !== "object") throw new Error("Unsupported window transfer value.");
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error("Window transfers must use plain JSON objects.");
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      throw new Error("Forbidden window transfer key.");
    }
    validatePlainJson(child);
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedString(value, max) {
  return typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
}

function isWindowId(value) {
  return typeof value === "string" && WINDOW_ID_PATTERN.test(value);
}

/** Window bounds a renderer may ask for: whole pixels, at least 400 x 300. */
function normalizeBounds(bounds) {
  if (!isPlainObject(bounds)) return null;
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 400 || height < 300) return null;
  const out = { width: Math.round(Math.min(width, 10000)), height: Math.round(Math.min(height, 10000)) };
  const x = Number(bounds.x);
  const y = Number(bounds.y);
  if (Number.isFinite(x) && Number.isFinite(y)) {
    out.x = Math.round(x);
    out.y = Math.round(y);
  }
  return out;
}

/** One tab on its way to another window: its open input (keeping its surface id), the
 * state its carriers exported, and the terminal endpoint whose PTY goes with it. */
function validateTabTransfer(tab) {
  if (!isPlainObject(tab)) throw new Error("Invalid tab transfer.");
  const surfaceId = boundedString(tab.surfaceId, 512);
  if (!surfaceId) throw new Error("Missing tab identity for transfer.");
  if (!isPlainObject(tab.input)) throw new Error("Invalid tab open input for transfer.");
  validatePlainJson(tab.input);
  if (tab.input.surfaceId !== surfaceId) throw new Error("A moving tab keeps its own surface id.");
  const state = tab.state === undefined ? {} : tab.state;
  if (!isPlainObject(state)) throw new Error("Invalid tab state for transfer.");
  validatePlainJson(state);
  if (Buffer.byteLength(JSON.stringify({ input: tab.input, state }), "utf8") > MAX_TAB_BYTES) {
    throw new Error(`A tab transfer exceeds ${MAX_TAB_BYTES} bytes.`);
  }
  const out = { surfaceId, input: tab.input, state };
  if (tab.terminalEndpointId !== undefined) {
    const endpointId = boundedString(tab.terminalEndpointId, 4096);
    if (!endpointId) throw new Error("Invalid terminal endpoint for transfer.");
    out.terminalEndpointId = endpointId;
  }
  return out;
}

/** `lens:window-move-tabs`: tabs to a new pop-out or to another open window. */
function validateMoveTabsPayload(payload) {
  if (!isPlainObject(payload)) throw new Error("Invalid tab move.");
  const target = payload.target;
  let checkedTarget;
  if (isPlainObject(target) && target.kind === "new") {
    const bounds = normalizeBounds(target.bounds);
    checkedTarget = bounds ? { kind: "new", bounds } : { kind: "new" };
  } else if (isPlainObject(target) && target.kind === "window" && isWindowId(target.windowId)) {
    checkedTarget = { kind: "window", windowId: target.windowId };
  } else {
    throw new Error("A tab move names a new window or an open window.");
  }
  if (!Array.isArray(payload.tabs) || payload.tabs.length > MAX_BATCH_TABS) {
    throw new Error(`A tab move carries at most ${MAX_BATCH_TABS} tabs.`);
  }
  const tabs = payload.tabs.map(validateTabTransfer);
  const ids = new Set(tabs.map((tab) => tab.surfaceId));
  if (ids.size !== tabs.length) throw new Error("A tab move names each tab once.");
  if (tabs.length === 0 && checkedTarget.kind === "new") throw new Error("A new window needs a tab.");
  return { target: checkedTarget, tabs, closeSource: payload.closeSource === true };
}

/** `lens:window-publish`: what a window holds, for one-instance-per-thing across windows. */
function validateWindowSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) throw new Error("Invalid window snapshot.");
  if (!Array.isArray(snapshot.surfaces) || snapshot.surfaces.length > MAX_SNAPSHOT_SURFACES) {
    throw new Error("Invalid window snapshot surfaces.");
  }
  validatePlainJson(snapshot.surfaces);
  if (Buffer.byteLength(JSON.stringify(snapshot.surfaces), "utf8") > MAX_SNAPSHOT_BYTES) {
    throw new Error("Window snapshot is too large.");
  }
  const surfaces = snapshot.surfaces.filter(
    (surface) => isPlainObject(surface) && boundedString(surface.id, 512),
  );
  return {
    title: boundedString(snapshot.title, 256) ?? "Lens",
    surfaces,
  };
}

function validateInboxAck(ack) {
  if (!isPlainObject(ack)) return { requestId: "", ok: false, error: "Invalid window acknowledgement." };
  const requestId = boundedString(ack.requestId, 128) ?? "";
  const surfaceIds = Array.isArray(ack.surfaceIds)
    ? ack.surfaceIds.filter((id) => typeof id === "string" && id && id.length <= 512)
    : [];
  const error = boundedString(ack.error, 512);
  return { requestId, ok: ack.ok === true, surfaceIds, ...(error ? { error } : {}) };
}

function validateFocusTab(input) {
  if (!isPlainObject(input) || !isWindowId(input.windowId)) throw new Error("Invalid window.");
  const surfaceId = boundedString(input.surfaceId, 512);
  if (!surfaceId) throw new Error("Invalid tab.");
  const openFile = input.openFile === undefined ? undefined : boundedString(input.openFile, 4096);
  if (input.openFile !== undefined && !openFile) throw new Error("Invalid file.");
  return { windowId: input.windowId, surfaceId, ...(openFile ? { openFile } : {}) };
}

/**
 * `lens:window-save-layout` (T-1806): a pop-out's serialized layout, mirrored in Lens
 * main beside its window record, so a storage failure in the renderer (denied read,
 * quota) does not lose the window's layout across a restart or a fallback close
 * (the T-1724 pattern: storage carries it; a second copy wins when storage fails).
 * A bounded string that parses as a JSON object; never interpreted here.
 */
function validateSavedLayout(value) {
  if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > MAX_LAYOUT_BYTES) {
    throw new Error("Invalid window layout.");
  }
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("Invalid window layout.");
  }
  if (!isPlainObject(parsed)) throw new Error("Invalid window layout.");
  validatePlainJson(parsed);
  return value;
}

module.exports = {
  MAX_BATCH_TABS,
  MAX_LAYOUT_BYTES,
  MAX_TAB_BYTES,
  isWindowId,
  normalizeBounds,
  validateFocusTab,
  validateInboxAck,
  validateMoveTabsPayload,
  validatePlainJson,
  validateSavedLayout,
  validateTabTransfer,
  validateWindowSnapshot,
};
