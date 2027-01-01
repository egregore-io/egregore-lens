// @vitest-environment jsdom
// Passive chips only inspect metadata. Peeks request bounded contents on interaction.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ReferenceScope } from "../ReferenceScope";
import { resetReferenceDataForTests } from "./referenceData";
import { __resetOverlaysForTest, peekTopModalOverlay } from "@/stores/workbench/overlays/overlayStore";
import type { OverlayRef } from "@/stores/workbench/overlays/overlayRef";
import { ChatImageGallery } from "@/ui/features/chat/attachments/ChatImageGallery";

const { openFile } = vi.hoisted(() => ({ openFile: vi.fn() }));
vi.mock("@/stores/workbench/explorer/explorerOpenRequests", async (original) => ({
  ...(await original<object>()),
  requestExplorerFileOpen: openFile,
}));

const ROOT = "/home/u/proj";
const LINKED = "/home/u/linked-notes";
const defaultRead = async (path: string, _cwd?: string | null, maxBytes?: number | null, _visit?: string | null, _expected?: string | null, project?: string | null): Promise<unknown> => ({
  automatic_preview: project === "p1" && path.startsWith(ROOT + "/") && !path.includes("/."),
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
  __resetOverlaysForTest();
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
    workspace: { getUserHomePath: async () => "/home/u", readFile },
  } as never));
});

afterEach(async () => {
  cleanup();
  delete (window as unknown as { lensElectron?: unknown }).lensElectron;
  await act(async () => undefined);
});

const chips = () => [...document.querySelectorAll<HTMLElement>(".lens-refchip--file")];
const readPaths = () => readFile.mock.calls.map((call) => call[0]);
type GalleryRef = Extract<OverlayRef, { kind: "chat-image-gallery" }>;

/** A picture opens in the gallery, and only there its contents are read: once, by the path of the chip, as Files reads them. Any other file opens in Files. */
async function opensAfterTheClick(path: string) {
  expect(fullImage).not.toHaveBeenCalled();
  expect(peekTopModalOverlay()).toBeNull();
  const thumbnails = thumbnail.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Open in app" }));
  if (!path.endsWith(".png")) {
    expect(openFile.mock.calls.map(([opened]) => opened)).toEqual([path]);
    return;
  }
  expect(openFile).not.toHaveBeenCalled();
  const ref = peekTopModalOverlay()?.ref as GalleryRef;
  expect(ref.images.map((image) => image.localPath)).toEqual([path]);
  render(<ChatImageGallery overlayRef={ref} close={vi.fn()} />);
  await waitFor(() => expect(fullImage.mock.calls).toEqual([[path]]));
  expect(thumbnail).toHaveBeenCalledTimes(thumbnails);
}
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
    [ROOT + "/.pgpass", ROOT + "/.pgpass"],
    [ROOT + "/.secrets/production.json", ROOT + "/.secrets/production.json"],
    [ROOT + "/alias.png", "/home/u/outside/image.png"],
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
    render(<ReferenceScope value={{ projectId: "p1" }}><StreamdownMarkdown content={path} /></ReferenceScope>);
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
    await opensAfterTheClick(path);
  });

  it("reads are capped, and an image goes only through the thumbnail bridge, never the full image", async () => {
    render(<ReferenceScope value={{ projectId: "p1" }}><StreamdownMarkdown content={`at ${ROOT}/big.rs:100000 and ${ROOT}/shot.png`} /></ReferenceScope>);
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
    expect(thumbnail).toHaveBeenCalledWith(`${ROOT}/shot.png`, `${ROOT}/shot.png`, "p1");
    expect(fullImage).not.toHaveBeenCalled();
  });

  it("a thumbnail over the cap is not kept", async () => {
    thumbnail.mockImplementation(async () => `data:image/png;base64,${"A".repeat(2_000_000)}`);
    render(<ReferenceScope value={{ projectId: "p1" }}><StreamdownMarkdown content={`see ${ROOT}/huge.png`} /></ReferenceScope>);
    await waitFor(() => expect(chips()[0]?.dataset.chipState).toBe("ready"));
    hover(chips()[0]);
    const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    await waitFor(() => expect(peek.querySelector(".lens-peek-loading")).toBeNull());
    expect(peek.querySelector("img")).toBeNull();
  });
});

it("a new project's hover and an unscoped hover cannot inherit an earlier preview", async () => {
  const path = ROOT + "/src/ui/design/tokens/palette.ts";
  const renderScope = (projectId?: string) => <ReferenceScope value={projectId ? { projectId } : null}><StreamdownMarkdown content={path} /></ReferenceScope>;
  const view = render(renderScope("p1"));
  hover(chips()[0]);
  await screen.findByText("SECRET=1", {}, { timeout: 2000 });
  for (const scope of ["p2", undefined]) {
    view.rerender(renderScope(scope));
    hover(chips()[0]);
    const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
    await within(peek).findByText("20 B");
    expect(peek.textContent).not.toContain("SECRET=1");
    fireEvent.click(within(peek).getByRole("button", { name: "Expand" }));
    await within(peek).findByText("SECRET=1");
    fireEvent.click(within(peek).getByRole("button", { name: "Collapse" }));
    await waitFor(() => expect(peek.textContent).not.toContain("SECRET=1"));
  }
});

it("an outside image loads only on deliberate expansion", async () => {
  const path = "/home/u/Downloads/task.png";
  render(<ReferenceScope value={{ projectId: "p1" }}><StreamdownMarkdown content={path} /></ReferenceScope>);
  fireEvent.focus(chips()[0]);
  const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
  await within(peek).findByText("20 B");
  expect(thumbnail).not.toHaveBeenCalled();
  fireEvent.click(within(peek).getByRole("button", { name: "Expand" }));
  await waitFor(() => expect(peek.querySelector("img")).toBeTruthy());
  expect(thumbnail).toHaveBeenCalledWith(path, path, undefined);
});

it("Expand stays bound to the target inspected during this visit", async () => {
  const link = "/home/u/Downloads/report.txt";
  const shown = "/home/u/Downloads/original.txt";
  let current = shown;
  readFile.mockImplementation(async (_path, _cwd, max, _visit, expected) => {
    if (expected && expected !== current) throw Error("File preview target changed");
    return { path: current, size_bytes: 30, contents: max ? "replacement contents" : "" };
  });
  render(<StreamdownMarkdown content={link} />);
  hover(chips()[0]);
  const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
  await within(peek).findByText("30 B");
  current = "/home/u/Downloads/replaced.txt";
  fireEvent.click(within(peek).getByRole("button", { name: "Expand" }));
  await within(peek).findByText("Preview unavailable.");
  expect(readFile.mock.calls.some(call => call[2] !== 0)).toBe(false);
});

it.each([
  ["deployment.key", "deployment.key"],
  ["client.PEM", "notes.md"],
  ["readme.md", "access-token.txt"],
  ["preview.png", "seCREt.png"],
  ["src/ui/design/tokens/designTokenRegistry.ts", "src/ui/design/tokens/designTokenRegistry.ts"],
])("keeps %s metadata-only until explicit Expand or Open", async (name, targetName) => {
  const path = ROOT + "/" + name;
  const canonical = ROOT + "/" + targetName;
  // An older host may only report project membership. The chip still withholds the read.
  readFile.mockImplementation(async () => ({ path: canonical, size_bytes: 20, automatic_preview: true, contents: "fixture bytes" }));
  render(<ReferenceScope value={{ projectId: "p1" }}><StreamdownMarkdown content={path} /></ReferenceScope>);
  fireEvent.focus(chips()[0]);
  const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
  await within(peek).findByText("20 B");
  expect(readFile.mock.calls.filter(call => call[2] !== 0)).toEqual([]);
  expect(thumbnail).not.toHaveBeenCalled();
  fireEvent.click(within(peek).getByRole("button", { name: "Expand" }));
  if (name.endsWith(".png")) {
    await waitFor(() => expect(peek.querySelector("img")).toBeTruthy());
    expect(thumbnail).toHaveBeenCalledWith(path, canonical, undefined);
  } else {
    await within(peek).findByText("fixture bytes");
    expect(readFile).toHaveBeenCalledWith(path, null, 8192, null, canonical, undefined);
  }
  await opensAfterTheClick(path);
});
