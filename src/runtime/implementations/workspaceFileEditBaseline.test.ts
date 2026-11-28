import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => ({
  hasBackendBridge: vi.fn(() => true),
  invokeBackend: vi.fn(),
  invokeBackendWithDevFallback: vi.fn(),
}));

import { invokeBackend } from "../transports/nativeBackend";
import { beginWorkspaceFileEdit, EDIT_BASELINE_INCOMPLETE } from "./tauriCommands";

// T-517: the door measured the full file; the bridge delivered 500,000 characters and a note.
const whole = Array.from({ length: 16000 }, (_, index) => `export const value${index} = ${index}; // filler\n`).join("") +
  "// END-OF-FILE-MARKER-T517\n";
const bytes = Buffer.from(whole, "utf8");
const doorResult = {
  path: "/notes/large.ts",
  editable: true,
  reason: null,
  grant_id: "grant-large",
  text: whole,
  size_bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  line_ending: "lf",
  bom: false,
};

describe("beginWorkspaceFileEdit baseline fidelity", () => {
  beforeEach(() => vi.mocked(invokeBackend).mockReset());
  afterEach(() => vi.unstubAllGlobals());

  it("opens a whole baseline above the bridge's string cap for editing", async () => {
    vi.mocked(invokeBackend).mockResolvedValueOnce(doorResult);
    const opened = await beginWorkspaceFileEdit("/notes/large.ts", "visit-1");
    expect(opened.editable).toBe(true);
    expect(opened.text).toBe(whole);
    expect(opened.text?.endsWith("// END-OF-FILE-MARKER-T517\n")).toBe(true);
  });

  it("refuses Edit when the baseline arrived shortened, and drops its grant and text", async () => {
    const shortened =
      whole.slice(0, 500_000) +
      `\n...[truncated ${(whole.length - 500_000).toLocaleString("en-US")} chars for Electron UI transport; backend data unchanged]`;
    vi.mocked(invokeBackend).mockResolvedValueOnce({ ...doorResult, text: shortened });
    const opened = await beginWorkspaceFileEdit("/notes/large.ts", "visit-1");
    expect(opened).toMatchObject({
      editable: false,
      grant_id: null,
      text: null,
      reason: EDIT_BASELINE_INCOMPLETE,
    });
  });

  it("refuses Edit when the digest cannot be computed (no Web Crypto)", async () => {
    vi.stubGlobal("crypto", undefined);
    vi.mocked(invokeBackend).mockResolvedValueOnce(doorResult);
    const opened = await beginWorkspaceFileEdit("/notes/large.ts", "visit-1");
    expect(opened).toMatchObject({ editable: false, grant_id: null, text: null, reason: EDIT_BASELINE_INCOMPLETE });
  });

  it("passes the door's own refusal through unchanged", async () => {
    const declined = { ...doorResult, editable: false, grant_id: null, text: null, reason: "It is too large to edit here." };
    vi.mocked(invokeBackend).mockResolvedValueOnce(declined);
    await expect(beginWorkspaceFileEdit("/notes/large.ts", "visit-1")).resolves.toEqual(declined);
  });
});
