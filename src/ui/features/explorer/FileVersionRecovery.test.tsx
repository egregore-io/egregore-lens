// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileVersionPreview } from "@/stores/workbench/explorer";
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
});
