// Startup-only state transfer, kept out of query parameters and persisted layout.
function nativeSurfaceStateFragment(transfer) {
  if (transfer === undefined) return "";
  if (!transfer || typeof transfer !== "object" || Array.isArray(transfer) ||
      typeof transfer.surfaceId !== "string" || !transfer.surfaceId.trim() || transfer.surfaceId.length > 512) {
    throw new Error("Invalid native surface identity.");
  }
  const snapshot = transfer.snapshot;
  function validate(value) {
    if (value === null || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) return;
    if (!value || typeof value !== "object") throw new Error("Native state must be JSON.");
    if (Array.isArray(value)) { value.forEach(validate); return; }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new Error("Native state must use plain JSON objects.");
    }
    for (const [key, child] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) throw new Error("Forbidden native state key.");
      validate(child);
    }
  }
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) throw new Error("Invalid native surface snapshot.");
  validate(snapshot);
  if (Buffer.byteLength(JSON.stringify(snapshot), "utf8") > 65536) throw new Error("Native state exceeds 65536 bytes.");
  return new URLSearchParams({ surfaceState: JSON.stringify({ surfaceId: transfer.surfaceId, snapshot }) }).toString();
}

module.exports = { nativeSurfaceStateFragment };
