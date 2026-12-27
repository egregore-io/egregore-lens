// @vitest-environment jsdom
// Files that agents name in a chat on Windows open like the ones named on Linux.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { parseLocalFileLink, resolveDocumentRelativeHref } from "@/ui/features/chat/rendering/localFileLink";
import { resolveMarkdownImageTarget } from "@/ui/features/chat/rendering/markdownWorkspaceImages";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { resetReferenceDataForTests } from "./chips/referenceData";
import { ReferenceText } from "./ReferenceLink";

const opened = vi.hoisted(() => [] as { path: string; line?: number }[]);
vi.mock("@/stores/workbench/explorer/explorerOpenRequests", async (original) => ({
  ...(await original<object>()),
  requestExplorerFileOpen: (path: string) => { opened.push({ path }); },
}));

beforeEach(() => {
  opened.length = 0;
  installLensRuntime(createTestRuntime({ workspace: { getUserHomePath: async () => "C:\\Users\\Ana" } } as never));
});
afterEach(async () => {
  cleanup();
  resetReferenceDataForTests();
  await act(async () => undefined);
});

async function openedFrom(content: string) {
  const view = render(<StreamdownMarkdown content={content} />);
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  for (const link of screen.queryAllByRole("link")) fireEvent.click(link);
  await act(async () => undefined);
  const paths = opened.map((file) => file.path);
  opened.length = 0;
  const text = view.container.textContent;
  view.unmount();
  return { paths, text };
}

const FILE = "C:\\Users\\Ana\\shop\\main.ts";

it.each([
  ["in a sentence", "I changed C:\\Users\\Ana\\shop\\main.ts, see there."],
  ["with slashes", "I changed C:/Users/Ana/shop/main.ts:12."],
  ["as code", "I changed `C:\\Users\\Ana\\shop\\main.ts:12`."],
  ["in bold", "**C:\\Users\\Ana\\shop\\main.ts**"],
  ["in a table", "| file |\n| --- |\n| C:\\Users\\Ana\\shop\\main.ts |"],
  ["in a list", "- C:\\Users\\Ana\\shop\\main.ts"],
  ["as a link", "[main](C:\\Users\\Ana\\shop\\main.ts:12)"],
  ["as a link with slashes", "[main](C:/Users/Ana/shop/main.ts#L12)"],
  ["as a file address", "[main](file:///C:/Users/Ana/shop/main.ts#L12)"],
  ["as a file address written by hand", "[main](file://C:/Users/Ana/shop/main.ts)"],
  ["as a bare file address", "See file:///C:/Users/Ana/shop/main.ts."],
  ["in the home folder", "See ~/shop/main.ts and there."],
  ["in the home folder, as code", "See `~\\shop\\main.ts`."],
])("opens a file named %s", async (_, content) => {
  expect((await openedFrom(content)).paths).toEqual([FILE]);
});

it("keeps the whole path where a folder begins with a sign Markdown reads", async () => {
  const path = "C:\\Users\\Ana\\.nexus\\_work\\(old)\\a_b.md";
  for (const content of [`See ${path} now.`, `**${path}**`, `See \`${path}\` now.`]) {
    const { paths, text } = await openedFrom(content);
    expect(paths).toEqual([path]);
    expect(text).not.toContain("undefined");
  }
});

it("opens the place that a path with dots names", async () => {
  expect((await openedFrom("See C:\\a\\..\\b.md now.")).paths).toEqual(["C:\\b.md"]);
});

it("opens a file named as code under a folder with a space, and takes no command for a file", async () => {
  expect((await openedFrom("`C:\\Users\\Ana Maria\\shop\\main.ts:3`")).paths).toEqual(["C:\\Users\\Ana Maria\\shop\\main.ts"]);
  expect((await openedFrom("[plan](<C:\\Users\\Ana Maria\\plan.md>)")).paths).toEqual(["C:\\Users\\Ana Maria\\plan.md"]);
  expect((await openedFrom("`C:\\bin\\node.exe src\\main.js`")).paths).toEqual(["C:\\bin\\node.exe"]);
});

it("links nothing that is no file on this computer", async () => {
  for (const content of [
    "\\\\server\\share\\a.md", "[a](\\\\server\\share\\a.md)", "[a](file://server/share/a.md)", "C:", "C:\\", "C:a.md",
    "a://b/c", "[a](c://b/c)", "note:/x", "[a](javascript:alert(1))",
  ]) expect((await openedFrom(content)).paths, content).toEqual([]);
});

it("opens a file named in a comment", async () => {
  render(<ReferenceText text={"Look at C:\\Users\\Ana\\shop\\main.ts, `C:\\Users\\Ana\\shop\\b.ts` and [this](C:/Users/Ana/shop/c.ts)."} />);
  const links = await waitFor(() => { const all = screen.getAllByRole("link"); expect(all).toHaveLength(3); return all; });
  for (const link of links) fireEvent.click(link);
  await act(async () => undefined);
  expect(opened.map((file) => file.path)).toEqual([FILE, "C:\\Users\\Ana\\shop\\b.ts", "C:\\Users\\Ana\\shop\\c.ts"]);
});

it("reads the line, the column and the heading beside a Windows path", () => {
  expect(parseLocalFileLink({ href: "C:\\a\\b.ts:12:4" })).toMatchObject({ path: "C:\\a\\b.ts", line: 12, column: 4 });
  expect(parseLocalFileLink({ href: "/C:/a/b.md#goals" })).toMatchObject({ path: "C:\\a\\b.md", anchor: "goals" });
});

it("finds the neighbours and the pictures of a document on Windows, and nothing outside its disk or project", () => {
  const doc = "C:\\shop\\docs\\plan.md";
  const next = (href: string) => parseLocalFileLink({ href, documentPath: doc })?.path ?? null;
  expect([next("./notes.md"), next("..\\readme.md"), next("sub/a%20b.md")])
    .toEqual(["C:\\shop\\docs\\notes.md", "C:\\shop\\readme.md", "C:\\shop\\docs\\sub\\a b.md"]);
  expect(resolveDocumentRelativeHref("../../../../x.md", doc)).toBeNull();
  expect(resolveMarkdownImageTarget("../img/a.png", doc, "C:\\shop")).toEqual({ kind: "workspace", resolvedPath: "C:\\shop\\img\\a.png", root: "C:\\shop" });
  expect(resolveMarkdownImageTarget("../../a.png", doc, "C:\\shop")).toEqual({ kind: "block" });
  expect(resolveMarkdownImageTarget("D:\\a.png", doc, "C:\\shop")).toEqual({ kind: "block" });
});
