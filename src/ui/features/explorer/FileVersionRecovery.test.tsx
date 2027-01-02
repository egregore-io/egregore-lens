// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileVersionPreview } from "@/stores/workbench/explorer";
import { FileOutlineRail } from "./FileOutlineRail";
import { FileVersionPreviewBar } from "./FileVersionPreviewBar";
import { FileVersionRail } from "./FileVersionRail";

const item = {
  ref: { file_id: "file-1", branch_id: "branch-1", revision: 2, record_id: "record-2" },
  ended_at_ns: 1_720_000_000_000_000_000,
  kind: "modified",
  entry_type: "file",
  size_bytes: 18,
  exists: true,
};

const preview = {
  item,
  result: {
    schema: "lens.file_version_read.v1" as const,
    session_id: "session-1",
    agent_id: "agent-1",
    scope_id: "scope-1",
    path: "/repo/file.ts",
    ref: item.ref,
    exists: true,
    contents: "older",
    lines: 1,
    tokens: 2,
    size_bytes: 5,
    binary: false,
  },
  file: {
    path: "/repo/file.ts",
    contents: "older",
    lines: 1,
    tokens: 2,
    size_bytes: 5,
    binary: false,
  },
} as FileVersionPreview;

describe("file-version recovery affordances", () => {
  afterEach(cleanup);

  it("keeps current authoritative and opens an earlier version in the rail", () => {
    const onSelect = vi.fn();
    render(
      <FileVersionRail
        path="/repo/file.ts"
        catalog={{
          schema: "lens.file_versions.v1",
          session_id: "session-1",
          agent_id: "agent-1",
          scope_id: "scope-1",
          path: "/repo/file.ts",
          available: true,
          items: [item],
          has_before: false,
        }}
        loading={false}
        onClose={vi.fn()}
        onSelect={onSelect}
        onLoadOlder={vi.fn()}
      />,
    );
    expect(screen.getByText("Current")).toBeTruthy();
    expect(screen.queryByText(/branch-1/i)).toBeNull();
    fireEvent.click(screen.getByTitle(/Open version from/i));
    expect(onSelect).toHaveBeenCalledWith(item);
  });

  it("requires an explicit second action before restoring one file", () => {
    const onBeginRestore = vi.fn();
    const onConfirmRestore = vi.fn();
    const view = render(
      <FileVersionPreviewBar
        preview={preview}
        compare={false}
        confirmingRestore={false}
        restorePending={false}
        onBack={vi.fn()}
        onCompare={vi.fn()}
        onBeginRestore={onBeginRestore}
        onCancelRestore={vi.fn()}
        onConfirmRestore={onConfirmRestore}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Restore this version/i }));
    expect(onBeginRestore).toHaveBeenCalledTimes(1);
    expect(onConfirmRestore).not.toHaveBeenCalled();

    view.rerender(
      <FileVersionPreviewBar
        preview={preview}
        compare={false}
        confirmingRestore
        restorePending={false}
        onBack={vi.fn()}
        onCompare={vi.fn()}
        onBeginRestore={onBeginRestore}
        onCancelRestore={vi.fn()}
        onConfirmRestore={onConfirmRestore}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore file" }));
    expect(onConfirmRestore).toHaveBeenCalledTimes(1);
  });

  it("wraps version buttons in listitems, shows row placeholders while loading, and marks errors as alerts", () => {
    const { rerender } = render(
      <FileVersionRail
        path="/repo/file.ts"
        catalog={{
          schema: "lens.file_versions.v1",
          session_id: "session-1",
          agent_id: "agent-1",
          scope_id: "scope-1",
          path: "/repo/file.ts",
          available: true,
          items: [item],
          has_before: false,
        }}
        loading={true}
        error="History unavailable"
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onLoadOlder={vi.fn()}
      />,
    );

    const list = screen.getByRole("list");
    const listitems = within(list).getAllByRole("listitem");
    expect(listitems).toHaveLength(1);
    expect(within(listitems[0]!).getByRole("button")).toBeTruthy();

    const loadingStatus = screen.getByRole("status");
    expect(loadingStatus.getAttribute("aria-busy")).toBe("true");
    expect(loadingStatus.getAttribute("data-shape")).toBe("rows");
    expect(screen.getByRole("alert").textContent).toBe("History unavailable");

    rerender(
      <FileVersionRail
        path="/repo/file.ts"
        catalog={null}
        loading={false}
        error={null}
        onClose={vi.fn()}
        onSelect={vi.fn()}
        onLoadOlder={vi.fn()}
      />,
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("supports Escape filter clear, IME guards, valid listitems, and arrow navigation in FileOutlineRail", () => {
    const onSelect = vi.fn();
    render(
      <FileOutlineRail
        outline={{
          heading: "Headings",
          searchPlaceholder: "Filter headings",
          items: [
            { id: "h1", label: "Intro", depth: 0, line: 1, kind: "heading" },
            { id: "h2", label: "Details", depth: 1, line: 10, kind: "heading" },
          ],
        }}
        activeLine={1}
        onSelect={onSelect}
      />,
    );

    const filterInput = screen.getByLabelText("Filter headings") as HTMLInputElement;
    filterInput.focus();
    fireEvent.change(filterInput, { target: { value: "Det" } });
    expect(within(screen.getByRole("list")).getAllByRole("listitem")).toHaveLength(1);

    fireEvent.keyDown(filterInput, { key: "Escape", isComposing: true });
    expect(filterInput.value).toBe("Det");
    fireEvent.keyDown(filterInput, { key: "Escape" });
    expect(filterInput.value).toBe("");

    const list = screen.getByRole("list");
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(2);
    const buttons = within(list).getAllByRole("button");

    fireEvent.keyDown(filterInput, { key: "ArrowDown", keyCode: 229 });
    expect(document.activeElement).toBe(filterInput);

    fireEvent.keyDown(filterInput, { key: "ArrowDown" });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(buttons[0]!, { key: "End" });
    expect(document.activeElement).toBe(buttons[1]);
    fireEvent.keyDown(buttons[1]!, { key: "Home" });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(buttons[0]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(filterInput);
  });
});
