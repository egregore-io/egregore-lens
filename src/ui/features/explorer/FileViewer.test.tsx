// @vitest-environment jsdom
import { vi, describe, it, expect, afterEach } from "vitest";
import { fireEvent, render, screen, cleanup } from "@testing-library/react";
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
    expect(screen.getByText("Open a page")).toBeTruthy();
    expect(screen.queryByText("No file selected")).toBeNull();
    expect(screen.queryByText("No page")).toBeNull();
  });

  it("exposes file tabs as native tab roles", () => {
    render(
      <FileViewer
        {...baseProps}
        file={{
          path: "/repo/report.md",
          contents: "# Report",
          lines: 1,
          tokens: 2,
          size_bytes: 8,
          truncated: false,
          binary: false,
        }}
        openFiles={[
          {
            path: "/repo/report.md",
            contents: "# Report",
            lines: 1,
            tokens: 2,
            size_bytes: 8,
            truncated: false,
            binary: false,
          },
        ]}
        activePath="/repo/report.md"
      />,
    );

    expect(
      screen.getByRole("tab", { name: /report.md/i }).getAttribute("aria-selected"),
    ).toBe("true");
  });

  it("renders pdf files with the Files pdf.js viewer", () => {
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

    expect(screen.getByText("pdf.js viewer")).toBeTruthy();
    expect(screen.getByLabelText("report.pdf first page")).toBeTruthy();
  });

  it("gives html files the same preview and source modes as markdown", () => {
    render(
      <FileViewer
        {...baseProps}
        file={{
          path: "/repo/index.html",
          contents: "<h1>Hello</h1>",
          lines: 1,
          tokens: 3,
          size_bytes: 14,
          truncated: false,
          binary: false,
        }}
        openFiles={[]}
        activePath="/repo/index.html"
      />,
    );

    expect(screen.getByTitle("index.html HTML preview")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Switch to source view" }));
    expect(screen.getByLabelText("Loading editor...")).toBeTruthy();
  });

  it("opens absolute paths from the path bar and keeps invalid paths inline", () => {
    const onOpenAddress = vi.fn();
    render(<FileViewer {...baseProps} onOpenAddress={onOpenAddress} />);

    const pathInput = screen.getByRole("textbox", { name: "Path or URL" });
    fireEvent.change(pathInput, { target: { value: "relative.md" } });
    fireEvent.submit(pathInput.closest("form")!);
    expect(screen.getByText("Enter an absolute path or URL.")).toBeTruthy();
    expect(onOpenAddress).not.toHaveBeenCalled();

    fireEvent.change(pathInput, { target: { value: "/repo/report.pdf" } });
    fireEvent.submit(pathInput.closest("form")!);
    expect(onOpenAddress).toHaveBeenCalledWith("/repo/report.pdf");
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
