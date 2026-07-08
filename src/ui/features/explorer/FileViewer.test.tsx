// @vitest-environment jsdom
import { vi, describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { FileViewer } from "./FileViewer";

const baseProps = {
  file: null,
  openFiles: [],
  activePath: null,
  loading: false,
  error: null,
  treeOpen: false,
  onToggleTree: vi.fn(),
  onSelectFile: vi.fn(),
  onCloseFile: vi.fn(),
};

describe("FileViewer skeleton", () => {
  afterEach(() => { cleanup(); });

  it("shows doc skeleton when loading a file", () => {
    render(<FileViewer {...baseProps} loading={true} />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("status").getAttribute("aria-label")).toBe("Loading file");
  });

  it("does not show skeleton when not loading", () => {
    render(<FileViewer {...baseProps} loading={false} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("No file open")).toBeTruthy();
  });

  it("renders routed stub tabs for net-new preview types", () => {
    render(
      <FileViewer
        {...baseProps}
        file={{
          path: "/repo/report.pdf",
          contents: "",
          lines: 0,
          tokens: 0,
          size_bytes: 0,
          truncated: false,
          binary: true,
        }}
        openFiles={[]}
        activePath="/repo/report.pdf"
      />,
    );

    expect(screen.getByText("PDF preview")).toBeTruthy();
    expect(screen.getByText("pdf.js viewer pending")).toBeTruthy();
  });

  it("lists tracked localhost processes when provided", () => {
    render(
      <FileViewer
        {...baseProps}
        localhostEntries={[
          {
            port: 5173,
            owner: "agent",
            purpose: "vite preview",
            pid: 1234,
          },
        ]}
      />,
    );

    expect(screen.getByText("Localhost tracker")).toBeTruthy();
    expect(screen.getByText(":5173")).toBeTruthy();
    expect(screen.getByText("agent")).toBeTruthy();
    expect(screen.getByText("vite preview")).toBeTruthy();
  });
});
