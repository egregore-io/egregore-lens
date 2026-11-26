// @vitest-environment jsdom
// Passive chips only inspect metadata. Peeks request bounded contents on interaction.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { resetReferenceDataForTests } from "./referenceData";

const { openFile } = vi.hoisted(() => ({ openFile: vi.fn() }));
vi.mock("@/stores/workbench/explorer/explorerOpenRequests", async (original) => ({
  ...(await original<object>()),
  requestExplorerFileOpen: openFile,
}));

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
  readFile.mockReset();
  readFile.mockImplementation(defaultRead);
  thumbnail.mockReset();
  thumbnail.mockImplementation(defaultThumbnail);
  fullImage.mockClear();
  openFile.mockClear();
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
  "/home/u/.ssh/id_rsa",
  `${ROOT}/.env`,
  `${ROOT}/.git/config`,
  "/home/u/.aws/credentials",
  "/home/u/.npmrc",
  "/etc/passwd",
  "/home/u/Downloads/temp/notes.md",
  "/home/u/proj-other/x.ts",
];

describe("file chip reads", () => {
  it("rendering paths only requests metadata, including hidden and external files", async () => {
    render(<StreamdownMarkdown content={PROBES.join(" , ")} />);
    await waitFor(() => expect(readPaths().sort()).toEqual([...PROBES].sort()));
    expect(readFile.mock.calls.every((call) => call[2] === 0)).toBe(true);
    expect(thumbnail).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain("SECRET=1");
  });

  it.each([
    ["/home/u/.ssh/id_ed25519", "/home/u/.ssh/id_ed25519"],
    ["/home/u/tmp/private.key", "/home/u/tmp/private.key"],
    ["/home/u/downloads/refresh-token.json", "/home/u/downloads/refresh-token.json"],
    ["/home/u/downloads/githubToken", "/home/u/downloads/githubToken"],
    ["/home/u/downloads/credentials.json", "/home/u/downloads/credentials.json"],
    ["/home/u/downloads/production.env", "/home/u/downloads/production.env"],
    ["/home/u/downloads/link.txt", "/home/u/.aws/credentials"],
    ["/home/u/downloads/link.png", "/home/u/.ssh/proof.png"],
  ])("hovering %s keeps contents private and the chip openable", async (path, canonical) => {
    readFile.mockImplementation(async () => ({ path: canonical, size_bytes: 14, contents: "DO NOT PREVIEW" }));
    render(<StreamdownMarkdown content={path} />);
    const [chip] = chips();
    hover(chip);
    const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    await waitFor(() => expect(peek.querySelector(".lens-peek-loading")).toBeNull());
    expect(readFile.mock.calls.filter((call) => call[2] !== 0)).toEqual([]);
    expect(thumbnail).not.toHaveBeenCalled();
    expect(peek.textContent).not.toContain("DO NOT PREVIEW");
    expect(chip.getAttribute("href")).toBe(path);
    expect(chip.getAttribute("aria-disabled")).toBeNull();
    expect(within(peek).getByText("14 B")).toBeTruthy();
    expect(within(peek).queryByText("Preview unavailable.")).toBeNull();
    fireEvent.click(within(peek).getByRole("button", { name: "Open" }));
    expect(openFile.mock.calls.map(([opened]) => opened)).toEqual([path]);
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
    const peekReads = readFile.mock.calls.filter((call) => call[2] !== 0);
    expect(peekReads.length).toBeGreaterThan(0);
    for (const call of peekReads) expect(call[2]).toBeLessThanOrEqual(65_536);
    expect(thumbnail).toHaveBeenCalledWith(`${ROOT}/shot.png`, `${ROOT}/shot.png`);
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
