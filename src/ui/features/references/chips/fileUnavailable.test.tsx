// @vitest-environment jsdom
// T-312: only a missing file is unavailable. Existing files open and preview across projects.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { resetReferenceDataForTests } from "./referenceData";

const opened = vi.hoisted(() => ({ files: [] as string[] }));
vi.mock("@/stores/workbench/explorer/explorerOpenRequests", async (original) => ({
  ...(await original<object>()),
  requestExplorerFileOpen: (path: string) => { opened.files.push(path); },
}));

const ROOT = "/home/u/proj";
const outside = [
  "/home/u/Projects/egregore-nexus/.git/internal-docs/specs/2026-11-25-hooks-producer-consumer-design.md",
  "/home/u/.local/share/nexus/core-runtime/20261125-t242-t142-t241-f3-r6b/install.sh",
];

beforeEach(() => {
  resetReferenceDataForTests();
  opened.files.length = 0;
  installLensRuntime(createTestRuntime({
    projects: {
      list: async () => ({ projects: [{ id: "p1", name: "Proj" }] }),
      get: async () => ({ resources: [{ kind: "repo", role: "primary", path: ROOT }] }),
      lookupRef: async () => { throw new Error("reference not found"); },
    },
    workspace: {
      getUserHomePath: async () => "/home/u",
      readFile: async (path: string) => {
        if (path.endsWith("restricted.ts")) throw new Error("workspace.read_workspace_file: Permission denied");
        if (outside.includes(path)) return { path, contents: "preview text", size_bytes: 12 };
        if (path.endsWith("here.ts")) return { path, contents: "x", lines: 1, tokens: 0, size_bytes: 1, binary: false };
        throw new Error(`No file at ${path}`);
      },
    },
  } as never));
});

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
});

const chip = (text: string) => [...document.querySelectorAll<HTMLElement>(".lens-refchip--file")].find((element) => element.textContent?.includes(text))!;

async function peekOf(element: HTMLElement) {
  fireEvent.pointerEnter(element, { pointerType: "mouse" });
  fireEvent.pointerMove(element, { pointerType: "mouse" });
  const peek = await screen.findByRole("tooltip", {}, { timeout: 2000 });
  await waitFor(() => expect(peek.querySelector(".lens-peek-loading")).toBeNull());
  return peek;
}

it("a read error keeps the file openable", async () => {
  const path = "/home/u/Downloads/restricted.ts";
  render(<StreamdownMarkdown content={path} />);
  const peek = await peekOf(chip(path));
  expect(peek.textContent).toContain("Preview unavailable.");
  expect(peek.textContent).not.toContain("Not found");
  fireEvent.click(chip(path));
  expect(opened.files).toEqual([path]);
});

it.each(outside)("previews %s and opens it in Files", async (path) => {
  render(<StreamdownMarkdown content={path} />);
  const peek = await peekOf(chip(path));
  expect(peek.textContent).not.toContain("preview text");
  fireEvent.click(within(peek).getByRole("button", { name: "Expand" }));
  await waitFor(() => expect(peek.textContent).toContain("preview text"));
  fireEvent.click(chip(path));
  expect(opened.files).toEqual([path]);
});

describe("an unavailable file offers nothing", () => {
  for (const [label, path, state] of [
    ["missing", `${ROOT}/gone.rs`, "missing"],
    ["missing outside the project folders", "/home/u/Downloads/temp/notes.md", "missing"],
  ] as const) {
    it(`${label}: the peek says it is unavailable, with no open, pin, Open or Copy; a click opens nothing`, async () => {
      render(<StreamdownMarkdown content={`see ${path} and ${ROOT}/here.ts`} />);
      await waitFor(() => expect(chip(path).dataset.chipState).toBe(state));
      const peek = await peekOf(chip(path));
      expect(peek.textContent).toContain("File unavailable");
      expect(peek.textContent).not.toContain("click to open");
      expect(peek.querySelectorAll("button")).toHaveLength(0);
      fireEvent.keyDown(chip(path), { key: "p" });
      expect(screen.queryByRole("dialog")).toBeNull();
      fireEvent.click(chip(path));
      expect(opened.files).toEqual([]);
      expect(chip(path).getAttribute("href")).toBeNull();
      expect(chip(path).getAttribute("aria-disabled")).toBe("true");
      // An available file still opens.
      fireEvent.click(chip("here.ts"));
      expect(opened.files).toEqual([`${ROOT}/here.ts`]);
    });
  }
});

describe("a chip shortens only when wider than the line, a file in the middle (hand check 2026-11-25)", () => {
  // Layout is measured in Chromium (task-audit/reference-chips/truncation);
  // here: the file label is head + tail + :line, the tail being its end.
  it("a file label keeps its last characters whole and its line after them; other kinds draw one label", async () => {
    const { middleSplit } = await import("./ReferenceChip");
    expect(middleSplit("2026-11-25-pty-draft-source-diagnosis.md")).toEqual(["2026-11-25-pty-draft-source-", "diagnosis.md"]);
    expect(middleSplit("tmux.rs")).toEqual(["tmux", ".rs"]);
    render(<StreamdownMarkdown content={`see ${ROOT}/here.ts:7`} />);
    await waitFor(() => expect(chip("here.ts").dataset.chipState).toBe("ready"));
    const label = chip("here.ts").querySelector(".lens-refchip-label")!;
    expect(label.getAttribute("data-middle")).toBe("true");
    expect([...label.children].map((part) => [part.className, part.getAttribute("data-label")])).toEqual([
      ["lens-refchip-head", "proj"], ["lens-refchip-tail", "/here.ts"], ["lens-refchip-suffix", ":7"],
    ]);
    expect(chip("here.ts").textContent).toBe(`${ROOT}/here.ts:7`);
  });
});
