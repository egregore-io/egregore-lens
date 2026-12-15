// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDoc } from "@/ui/extensions/host";
import { PageChangedError, ProjectPageSource, type PageSourceEditorProps } from "./ProjectPageSource";
import { createPageComponentRegistry, PageComponentRegistryProvider } from "./pageComponents/registry";

const readLatest = vi.hoisted(() => vi.fn());
vi.mock("@/ui/extensions/host", () => ({ readProjectDoc: readLatest }));

vi.mock("./ProjectPageComponentPalette", () => ({ ProjectPageComponentPalette: () => null }));

afterEach(cleanup);

function Editor({ contents, onChange, onCursorChange, onSave }: PageSourceEditorProps) {
  return <textarea aria-label="Page source" value={contents}
    onChange={event => {
      onChange?.(event.target.value);
      onCursorChange?.({ line: event.target.value.split("\n").length, column: 1 });
    }}
    onKeyDown={event => {
      if (event.ctrlKey && event.key === "s") void onSave?.(contents);
    }}
  />;
}

function setup(initialDraft: string, registry = createPageComponentRegistry()) {
  const doc: ProjectDoc & { sha256: string } = {
    project_id: "project-1", kind: "plans", slug: "roadmap", title: "Roadmap", status: "draft",
    importance: "", updated_at: 123, path: "/project/plans/roadmap.md", wikilinks: [], metadata: {},
    content: "# Original", body: "# Original", sha256: "a".repeat(64),
  };
  const writer = vi.fn(async () => doc);
  const onSaved = vi.fn();
  const onDraftChange = vi.fn();
  render(<PageComponentRegistryProvider registry={registry}>
    <ProjectPageSource doc={doc} source={doc.content} projectId={doc.project_id} initialDraft={initialDraft}
      writer={writer} onSaved={onSaved} onCancel={vi.fn()} onReload={vi.fn()} Editor={Editor}
      onDraftChange={onDraftChange} />
  </PageComponentRegistryProvider>);
  const region = screen.getByRole("region", { name: "Live preview" });
  return { doc, writer, onSaved, onDraftChange, region, preview: within(region), source: screen.getByLabelText("Page source") };
}

describe("page source live preview", () => {
  it("previews a recovered draft and updates it without moving focus or saving until Ctrl+S", async () => {
    const { source, preview, writer, onSaved, onDraftChange } = setup("# Recovered");
    expect(preview.getByRole("heading", { name: "Recovered" })).toBeTruthy();
    source.focus();
    const content = "# Current\n\n**Review** the plan.";
    fireEvent.change(source, { target: { value: content } });
    expect(await preview.findByRole("heading", { name: "Current" })).toBeTruthy();
    expect(preview.getByText("Review").tagName).toBe("STRONG");
    expect(screen.getByText("Markdown · line 3")).toBeTruthy();
    expect(document.activeElement).toBe(source);
    expect(onDraftChange).toHaveBeenLastCalledWith(content);
    expect(writer).not.toHaveBeenCalled();
    fireEvent.keyDown(source, { key: "s", ctrlKey: true });
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(writer).toHaveBeenCalledWith({ projectId: "project-1", kind: "plans", slug: "roadmap",
      expectedSha256: "a".repeat(64), content });
  });

  it("never runs installed plugin code, embeds HTML, or creates remote links or images", () => {
    const registry = createPageComponentRegistry();
    const view = vi.fn(() => <button>Send</button>);
    const drawsNothing = vi.fn(() => false);
    registry.register({ tag: "MessagePM", provider: "action-board", label: "Message PM",
      group: "Action Board", props: [], render: view, drawsNothing });
    const { region, writer } = setup([
      "---", "plugins: [action-board]", "---", "", "<MessagePM />", "",
      "![Alt](https://example.org/image) [Label](https://example.org)", "",
      "<img src='https://example.org/image'>", "", "<script>alert(1)</script>",
    ].join("\n"), registry);
    expect(region.querySelector('[data-component="MessagePM"][data-state="missing"]')).toBeTruthy();
    expect(region.querySelector("button, a, img, script")).toBeNull();
    expect(region.textContent).toContain("Label");
    expect(view).not.toHaveBeenCalled();
    expect(drawsNothing).not.toHaveBeenCalled();
    expect(writer).not.toHaveBeenCalled();
  });

  it("keeps line diagnostics available while typing and renders the corrected draft", async () => {
    const { source, preview, writer } = setup("# Plan\n\n<BottomLine>");
    expect(screen.getByLabelText("Problems in this page").textContent).toContain("Line 3");
    fireEvent.change(source, { target: { value: "# Plan\n\n<BottomLine>\nCompleted\n</BottomLine>" } });
    expect(await preview.findByText("Completed")).toBeTruthy();
    expect(screen.queryByLabelText("Problems in this page")).toBeNull();
    expect(writer).not.toHaveBeenCalled();
  });

  it("renders declared inert examples, Markdown tables and fenced code", () => {
    const { preview, region } = setup([
      "---", "plugins: [NerveCenter]", "---", "",
      '<NerveCenter.Steps items={[["Review", "Confirm the scope"]]} />', "",
      "| Step | Result |", "| --- | --- |", "| One | Ready |", "",
      "```html", "<button>Literal</button>", "```",
    ].join("\n"));
    expect(preview.getByText("Confirm the scope")).toBeTruthy();
    expect(preview.getByRole("cell", { name: "Ready" })).toBeTruthy();
    expect(region.querySelector("pre code")?.textContent).toBe("<button>Literal</button>");
    expect(region.querySelector("button")).toBeNull();
  });
});

describe("source conflict review", () => {
  it("ignores an old comparison after typing and blocks Ctrl+S even while comparison is visible", async () => {
    const { doc, source, writer } = setup("My draft");
    writer.mockRejectedValueOnce(new PageChangedError());
    let answer!: (value: ProjectDoc) => void;
    readLatest.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    fireEvent.keyDown(source, { key: "s", ctrlKey: true });
    fireEvent.click(await screen.findByRole("button", { name: "Compare" }));
    fireEvent.change(source, { target: { value: "My updated draft" } });
    await act(async () => answer({ ...doc, content: "Old response" }));
    expect(screen.queryByRole("region", { name: "On disk" })).toBeNull();
    readLatest.mockResolvedValueOnce({ ...doc, content: "New response", sha256: "b".repeat(64) });
    fireEvent.click(screen.getByRole("button", { name: "Compare" }));
    expect((await screen.findByRole("region", { name: "On disk" })).textContent).toContain("New response");
    fireEvent.keyDown(source, { key: "s", ctrlKey: true });
    expect(writer).toHaveBeenCalledTimes(1);
    expect((source as HTMLTextAreaElement).value).toBe("My updated draft");
  });

  it.each([
    { project_id: "elsewhere" }, { path: "/other/file.md" }, { kind: "docs" }, { slug: "other" },
    { sha256: undefined }, { sha256: "invalid" }, { content: undefined },
    { content: "Partial\n...[truncated 41 chars for Electron UI transport; backend data unchanged]" },
  ])("rejects a different or unverified comparison source %o", async patch => {
    const { doc, writer, source } = setup("Local changes");
    writer.mockRejectedValueOnce(new PageChangedError());
    fireEvent.keyDown(source, { key: "s", ctrlKey: true });
    readLatest.mockResolvedValueOnce({ ...doc, ...patch });
    fireEvent.click(await screen.findByRole("button", { name: "Compare" }));
    await screen.findByText(/Page location changed|Could not verify the full saved revision/);
    expect(screen.queryByRole("button", { name: "Replace saved page with my draft" })).toBeNull();
    expect((source as HTMLTextAreaElement).value).toBe("Local changes");
    expect(writer).toHaveBeenCalledTimes(1);
  });
});
