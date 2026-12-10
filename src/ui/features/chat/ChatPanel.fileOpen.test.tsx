// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { createTestRuntime, installLensRuntime } from "@/runtime";
import { resetReferenceDataForTests } from "@/ui/features/references/chips/referenceData";
import { ChatPanel } from "./ChatPanel";
import StreamdownMarkdown from "./rendering/StreamdownMarkdown";
import { ToolCallRow } from "./rows/ToolCallRow";

const routes = vi.hoisted(() => ({
  activate: vi.fn<(id: string, options: unknown) => string | undefined>(),
  read: vi.fn(),
  open: vi.fn(),
  toast: vi.fn(),
}));
const plainPath = "/repo/readme.md";
const boldPath = "/repo/src/app.tsx";
const listPath = "/repo/docs/notes.md";
const tablePath = "/repo/docs/plan.md";
const authoredPath = "/repo/another.md";
const canonicalFencePath = "/repo/src/fence.ts";
const files = new Set([plainPath, boldPath, listPath, tablePath, authoredPath, "src/fence.ts"]);
const markdown = [
  `See ${plainPath}.`,
  `And **${boldPath}**.`,
  `- ${listPath}`,
  `| File | Note |\n| --- | --- |\n| ${tablePath} | edit |`,
  `[Authored link](${authoredPath})`,
  "```ts:src/fence.ts\nconst x = 1;\n```",
].join("\n\n");

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: routes.open }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: routes.activate }));
vi.mock("@/stores/toasts", () => ({ toast: routes.toast }));
vi.mock("./lens-copilot", async () => {
  const { default: Markdown } = await import("./rendering/StreamdownMarkdown");
  return { LensChatHistory: () => <Markdown content={markdown} /> };
});

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  routes.activate.mockReturnValue("existing-editor-id");
  routes.read.mockImplementation(async (path: string) => {
    if (!files.has(path)) throw new Error(`ENOENT: ${path}`);
    return {
      // File chips keep the written path even when the host reports a canonical one.
      path: path === "src/fence.ts" ? canonicalFencePath : `/canonical${path}`,
      contents: "",
      lines: 1,
      size_bytes: 1,
      binary: false,
    };
  });
  installLensRuntime(createTestRuntime({ workspace: { readFile: routes.read } } as never));
});

afterEach(() => {
  cleanup();
  resetReferenceDataForTests();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function renderChat() {
  const contract = createChatPlaneContract().buildConversation({
    identity: { chatId: "chat-files", scope: "primary" },
    transcript: { rows: [], messages: [] },
    composer: { inFlight: false, submit() {} },
  });
  return render(<ChatPanel contract={contract} />);
}

// T-910 (main-v3; replaces the forced right-rail slot): a chat file click asks for the
// one shared Editor without forcing the rail. The Editor is focused where it already is,
// else opened as a tab in the top pane; the open still addresses that exact Editor.
function expectRailOpen(path: string) {
  expect(routes.activate).toHaveBeenCalledExactlyOnceWith("files", { reveal: true, filesMode: "edit" });
  expect(routes.open).toHaveBeenCalledExactlyOnceWith(path, { targetSurfaceId: "existing-editor-id" });
}

describe("chat transcript file opens", () => {
  it.each([
    [plainPath, plainPath],
    [boldPath, boldPath],
    [listPath, listPath],
    [tablePath, tablePath],
    ["Authored link", authoredPath],
  ])("opens %s in the admitted rail Editor with its written path", async (name, path) => {
    renderChat();
    const link = await screen.findByRole("link", { name });
    await waitFor(() => expect(link.getAttribute("href")).toBe(path));
    fireEvent.click(link);
    expectRailOpen(path);
  });

  it("keeps the rail target in the peek Open in app action", async () => {
    renderChat();
    const link = await screen.findByRole("link", { name: plainPath });
    fireEvent.pointerEnter(link, { pointerType: "mouse" });
    fireEvent.pointerMove(link, { pointerType: "mouse" });
    const peek = await screen.findByRole("tooltip");
    fireEvent.click(await within(peek).findByRole("button", { name: "Open in app" }));
    expectRailOpen(plainPath);
  });

  it("keeps the rail target when a deferred context menu closes", async () => {
    renderChat();
    const link = await screen.findByRole("link", { name: plainPath });
    fireEvent.contextMenu(link);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open file" }));
    await waitFor(() => expectRailOpen(plainPath));
  });

  it("opens a verified fence name with its existing canonical-path policy", async () => {
    renderChat();
    fireEvent.click(await screen.findByTestId("chat-code-open-file"));
    expectRailOpen(canonicalFencePath);
  });

  it("opens the touched file in the rail from the tool-result menu", async () => {
    render(<ToolCallRow chip={{
      id: "read-file", kind: "tool_call", name: "file_manager_read", status: "done",
      timestamp: 1, params: { path: plainPath },
    }} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "done" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open file" }));
    expectRailOpen(plainPath);
  });

  it("does not enqueue an unaddressed request when the right rail refuses", async () => {
    routes.activate.mockReturnValue(undefined);
    renderChat();
    fireEvent.click(await screen.findByRole("link", { name: plainPath }));
    expect(routes.activate).toHaveBeenCalledExactlyOnceWith("files", { reveal: true, filesMode: "edit" });
    expect(routes.open).not.toHaveBeenCalled();
    expect(routes.toast).toHaveBeenCalledExactlyOnceWith({
      kind: "error", message: "Could not open the file.",
    });
  });

  it("does not change the file-open route for authored Markdown outside chat", async () => {
    routes.activate.mockReturnValue(undefined);
    render(<StreamdownMarkdown content={`[Outside chat](${authoredPath})`} />);
    fireEvent.click(await screen.findByRole("link", { name: "Outside chat" }));
    expect(routes.activate).toHaveBeenCalledExactlyOnceWith("files", { reveal: true, filesMode: "edit" });
    expect(routes.open).toHaveBeenCalledExactlyOnceWith(authoredPath);
  });
});
