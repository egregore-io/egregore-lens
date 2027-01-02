"use strict";

// What a phone may read of a file that is no text and no picture: a PDF, or a film with a picture track.
// The name says nothing here, and neither does the kind of container: a sound or a still picture can sit in the same one.
const fs = require("node:fs");
const path = require("node:path");

const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_PIECE_BYTES = 1024 * 1024;
const HEAD_BYTES = 64 * 1024;
const MAX_INDEX_BYTES = 16 * 1024 * 1024;

async function bytesAt(file, from, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, from);
  return buffer.subarray(0, bytesRead);
}

/** Whether the index of an MP4 or QuickTime file names a picture track. */
async function movieHasPicture(file, size) {
  for (let at = 0, seen = 0; at + 8 <= size && seen < 1000; seen += 1) {
    const box = await bytesAt(file, at, 16);
    if (box.length < 8) return false;
    const kind = box.toString("latin1", 4, 8);
    let length = box.readUInt32BE(0);
    if (length === 0) length = size - at;
    else if (length === 1) length = box.length === 16 ? Number(box.readBigUInt64BE(8)) : 0;
    if (length < 8) return false;
    if (kind === "moov") {
      const index = (await bytesAt(file, at, Math.min(length, size - at, MAX_INDEX_BYTES))).toString("latin1");
      // A track's handler: its box name, four bytes of version, four of an older kind, then what it holds.
      for (let found = index.indexOf("hdlr"); found >= 0; found = index.indexOf("hdlr", found + 4)) {
        if (index.slice(found + 12, found + 16) === "vide") return true;
      }
      return false;
    }
    at += length;
  }
  return false;
}

async function isPreview(file, size) {
  const head = (await bytesAt(file, 0, HEAD_BYTES)).toString("latin1");
  if (head.startsWith("%PDF-")) return true;
  if (head.startsWith("\x1a\x45\xdf\xa3")) return /V_(?:VP[89]|AV1|MPEG|THEORA|UNCOMPRESSED|MS\/)/.test(head);
  if (head.startsWith("OggS")) return head.includes("\x80theora") || head.includes("OVP80");
  if (head.startsWith("RIFF") && head.startsWith("AVI ", 8)) return head.includes("vids");
  return ["ftyp", "moov", "mdat", "wide", "free", "skip"].includes(head.slice(4, 8)) && movieHasPicture(file, size);
}

/** One piece of such a file. Each piece is checked anew, on the same open file it is read from. */
async function readPreviewPiece(args = {}) {
  if (typeof args.path !== "string" || !path.isAbsolute(args.path)) throw new Error("A full path is required.");
  const resolved = await fs.promises.realpath(args.path);
  if (!(await fs.promises.stat(resolved)).isFile()) throw new Error("Not a regular file");
  const file = await fs.promises.open(resolved, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Not a regular file");
    if (stat.size > MAX_FILE_BYTES) throw new Error("File exceeds the 50 MiB preview limit");
    if (!await isPreview(file, stat.size)) throw new Error("Only PDF and video files can be opened on this phone.");
    const offset = Number.isSafeInteger(args.offset) && args.offset > 0 ? args.offset : 0;
    const length = Number.isSafeInteger(args.length) ? Math.max(1, Math.min(args.length, MAX_PIECE_BYTES)) : MAX_PIECE_BYTES;
    const piece = await bytesAt(file, offset, length);
    return {
      path: resolved, offset, size_bytes: piece.length, total_bytes: stat.size,
      eof: offset + piece.length >= stat.size, data_base64: piece.toString("base64"),
    };
  } finally {
    await file.close();
  }
}

module.exports = { readPreviewPiece };
