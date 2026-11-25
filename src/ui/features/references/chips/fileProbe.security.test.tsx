// @vitest-environment jsdom
// Lens reviewer P1 (security), 2026-11-25: a message naming ~/.ssh/id_rsa,
// a repo's .env or /etc/passwd must not make Lens probe or read it. A file
// chip touches the filesystem only for a plain path inside a project's
// registered or linked folders; anything else is an unavailable chip with
// NO filesystem call (no existence probe on mount, no read on hover), and
// images go only through the capped thumbnail bridge.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { resetReferenceDataForTests } from "./referenceData";

const ROOT = "/home/u/proj";
const LINKED = "/home/u/linked-notes";
const defaultRead = async (path: string, _cwd?: string | null, maxBytes?: number | null): Promise<unknown> => ({
  path, contents: "SECRET=1\nline two\n", lines: 2, tokens: 0, size_bytes: 20, binary: false, maxBytes,
});
const defaultThumbnail = async (_path: string) => "data:image/png;base64,AAAA";
const readFile = vi.fn(defaultRead);
const thumbnail = vi.fn(defaultThumbnail);
const fullImage = vi.fn(async (_path: string) => "data:image/png;base64,FULL");

beforeEach(async () => {
  resetReferenceDataForTests();
  // The roots are re-read per test (an opaque import, so this file also runs where the guard is absent).
  const guardModule = "./localFileGuard";
  const guard = (await import(/* @vite-ignore */ guardModule).catch(() => null)) as { resetProjectFileRootsForTests?: () => void } | null;
  guard?.resetProjectFileRootsForTests?.();
  readFile.mockReset();
  readFile.mockImplementation(defaultRead);
  thumbnail.mockReset();
  thumbnail.mockImplementation(defaultThumbnail);
  fullImage.mockClear();
  (window as unknown as { lensElectron?: unknown }).lensElectron = { readToolImageThumbnail: thumbnail, readWorkspaceImageDataUrl: fullImage };
  installLensRuntime(createTestRuntime({
    projects: {
      list: async () => ({ projects: [{ id: "p1", name: "Proj" }, { id: "p2", name: "Notes" }] }),
      get: async (id: string) => ({
        resources: id === "p1"
          ? [{ kind: "repo", role: "primary", path: ROOT }, { kind: "folder", role: "internal", path: "/home/u/internal" }]
          : [{ kind: "folder", role: "linked", path: LINKED }],
      }),
      lookupRef: async () => { throw new Error("reference not found"); },
    },
    workspace: { getUserHomePath: async () => "/home/u", readFile: (path: string, cwd?: string | null, max?: number | null) => readFile(path, cwd, max) },
  } as never));
});

afterEach(async () => {
  cleanup();
  delete (window as unknown as { lensElectron?: unknown }).lensElectron;
  await act(async () => undefined);
});

const chips = () => [...document.querySelectorAll<HTMLElement>(".lens-refchip--file")];
const readPaths = () => readFile.mock.calls.map((call) => call[0]);
function hover(element: Element) {
  fireEvent.pointerEnter(element, { pointerType: "mouse" });
  fireEvent.pointerMove(element, { pointerType: "mouse" });
}

const PROBES = [
  "~/.ssh/id_rsa",
  `${ROOT}/.env`,
  `${ROOT}/.git/config`,
  `${ROOT}/sub/../../.aws/credentials`,
  "/home/u/.npmrc",
  "/etc/passwd",
  "/home/u/Downloads/temp/notes.md",
  "/home/u/proj-other/x.ts",
];

describe("a file chip reads only inside the project folders", () => {
  it("dot files, dot folders, .. steps, system folders and paths outside the projects: no probe on mount", async () => {
    render(<StreamdownMarkdown content={`${PROBES.join(" , ")} , ${ROOT}/src/app.ts , ${LINKED}/today.md\n\nEND`} />);
    await screen.findByText(/END/);
    await waitFor(() => expect(chips().every((chip) => chip.dataset.chipState !== "loading")).toBe(true));
    // Only the two paths inside a project's folders were probed, one byte each.
    expect(readPaths().sort()).toEqual([`${LINKED}/today.md`, `${ROOT}/src/app.ts`]);
    expect(readFile.mock.calls.every((call) => call[2] === 1)).toBe(true);
    const states = chips().map((chip) => [chip.textContent, chip.dataset.chipState]);
    for (const [text, state] of states) {
      const inside = text === `${ROOT}/src/app.ts` || text === `${LINKED}/today.md`;
      expect([text, state]).toEqual([text, inside ? "ready" : "blocked"]);
    }
  });

  it("hovering a blocked path reads nothing and shows nothing of the file", async () => {
    render(<StreamdownMarkdown content={"secrets in /etc/passwd and /home/u/proj/.env"} />);
    await waitFor(() => expect(chips()).toHaveLength(2));
    for (const chip of chips()) {
      hover(chip);
      const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
      await waitFor(() => expect(peek.querySelector(".lens-peek-loading")).toBeNull());
      expect(peek.textContent).not.toContain("SECRET");
      expect(peek.textContent).toContain("only inside this project");
      fireEvent.pointerLeave(chip, { pointerType: "mouse" });
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    }
    expect(readFile).not.toHaveBeenCalled();
  });

  it("a path that resolves (a link) outside the project folders is not shown", async () => {
    readFile.mockImplementation(async () => ({
      path: "/home/u/.ssh/id_rsa", contents: "PRIVATE KEY", lines: 1, tokens: 0, size_bytes: 11, binary: false,
    }));
    render(<StreamdownMarkdown content={`see ${ROOT}/innocent.txt`} />);
    await waitFor(() => expect(chips()[0]?.dataset.chipState).toBe("blocked"));
    hover(chips()[0]);
    const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    await waitFor(() => expect(peek.querySelector(".lens-peek-loading")).toBeNull());
    expect(peek.textContent).not.toContain("PRIVATE KEY");
  });

  it("reads are capped, and an image goes only through the thumbnail bridge, never the full image", async () => {
    render(<StreamdownMarkdown content={`at ${ROOT}/big.rs:100000 and ${ROOT}/shot.png`} />);
    await waitFor(() => expect(chips().every((chip) => chip.dataset.chipState === "ready")).toBe(true));
    for (const chip of chips()) {
      hover(chip);
      await screen.findByRole("tooltip", {}, { timeout: 2000 });
      await waitFor(() => expect(document.querySelector(".lens-peek .lens-peek-loading")).toBeNull());
      fireEvent.pointerLeave(chip, { pointerType: "mouse" });
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    }
    const peekReads = readFile.mock.calls.filter((call) => call[2] !== 1);
    expect(peekReads.length).toBeGreaterThan(0);
    for (const call of peekReads) expect(call[2]).toBeLessThanOrEqual(65_536);
    expect(thumbnail).toHaveBeenCalledWith(`${ROOT}/shot.png`);
    expect(fullImage).not.toHaveBeenCalled();
  });

  it("a thumbnail over the cap is not kept", async () => {
    thumbnail.mockImplementation(async () => `data:image/png;base64,${"A".repeat(2_000_000)}`);
    render(<StreamdownMarkdown content={`see ${ROOT}/huge.png`} />);
    await waitFor(() => expect(chips()[0]?.dataset.chipState).toBe("ready"));
    hover(chips()[0]);
    const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    await waitFor(() => expect(peek.querySelector(".lens-peek-loading")).toBeNull());
    expect(peek.querySelector("img")).toBeNull();
  });
});

describe("a folder the user linked may live under a dot folder; nothing hidden inside it is read", () => {
  it("an agent worktree under ~/.local/state is readable once linked; its .git and .env never are", async () => {
    const { readableLocalPath } = await import("./localFileGuard");
    const roots = ["/home/u/.local/state/nexus/nightly-merge"];
    expect(readableLocalPath("/home/u/.local/state/nexus/nightly-merge/gateway/src/router.ts", roots)).toBe(true);
    for (const path of [
      "/home/u/.local/state/nexus/nightly-merge/.git/config",
      "/home/u/.local/state/nexus/nightly-merge/gateway/.env",
      "/home/u/.local/state/nexus/other/x.ts",
      "/home/u/.local/state/nexus/nightly-merge/../other/x.ts",
      "/home/u/.ssh/id_rsa",
      "/etc/passwd",
    ]) expect(readableLocalPath(path, roots), path).toBe(false);
  });
});
