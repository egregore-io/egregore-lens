// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MockupCompareView, type ComparePane, type MockupCompareViewProps } from "./MockupCompareView";

type Report = Parameters<Parameters<NonNullable<NonNullable<Window["lensElectron"]>["onMockupReport"]>>[0]>[0];
const listeners = new Set<(report: Report) => void>();
let mockupPick: ReturnType<typeof vi.fn>;

function emitReport(report: Report) {
  for (const callback of listeners) callback(report);
}

beforeEach(() => {
  listeners.clear();
  mockupPick = vi.fn(async () => true);
  window.lensElectron = {
    mockupPick,
    onMockupReport: (callback: (report: Report) => void) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
  } as unknown as NonNullable<Window["lensElectron"]>;
});

afterEach(() => {
  cleanup();
  delete (window as { lensElectron?: unknown }).lensElectron;
});

function pane(over: Partial<ComparePane> = {}): ComparePane {
  return {
    label: "v1",
    caption: "File",
    url: "https://lens-mockups.invalid/t1/a.html",
    partition: "lens-mockups",
    status: "ready",
    ...over,
  };
}

function props(over: Partial<MockupCompareViewProps> = {}): MockupCompareViewProps {
  return {
    left: pane({ label: "v1", url: "https://lens-mockups.invalid/t1/a.html" }),
    right: pane({ label: "v2", caption: "Operator", url: "https://lens-mockups.invalid/t2/a.html" }),
    zoom: 1,
    onExit: vi.fn(),
    ...over,
  };
}

function guestReady(view: HTMLElement, id: number) {
  const el = view as HTMLElement & { getWebContentsId?: () => number; setZoomFactor?: (f: number) => void };
  el.getWebContentsId = () => id;
  el.setZoomFactor = vi.fn();
  act(() => {
    el.dispatchEvent(new Event("dom-ready"));
  });
  return el;
}

describe("MockupCompareView", () => {
  it("renders dual webviews with picking: false, handles independent guestId size reports, and shares zoom", () => {
    const { rerender } = render(<MockupCompareView {...props()} />);
    const views = screen.getAllByTestId("mockups-compare-webview");
    expect(views).toHaveLength(2);
    expect(views[0].getAttribute("partition")).toBe("lens-mockups");
    expect(views[1].getAttribute("partition")).toBe("lens-mockups");

    const leftEl = guestReady(views[0], 11);
    const rightEl = guestReady(views[1], 22);
    expect(mockupPick).toHaveBeenCalledWith({ webContentsId: 11, picking: false });
    expect(mockupPick).toHaveBeenCalledWith({ webContentsId: 22, picking: false });

    act(() => {
      emitReport({ webContentsId: 11, type: "size", width: 480, height: 1200 });
      emitReport({ webContentsId: 22, type: "size", width: 480, height: 1600 });
      emitReport({ webContentsId: 99, type: "size", width: 480, height: 9999 });
    });

    expect(views[0].parentElement!.style.height).toBe("1200px");
    expect(views[1].parentElement!.style.height).toBe("1600px");

    rerender(<MockupCompareView {...props({ zoom: 1.5 })} />);
    expect(leftEl.setZoomFactor).toHaveBeenLastCalledWith(1.5);
    expect(rightEl.setZoomFactor).toHaveBeenLastCalledWith(1.5);
    expect(views[0].parentElement!.style.width).toBe("720px");
    expect(views[0].parentElement!.style.height).toBe("1800px");
    expect(views[1].parentElement!.style.width).toBe("720px");
    expect(views[1].parentElement!.style.height).toBe("2400px");
  });

  it("shows changed-count badge on the right pane when changedCount > 0 and omits URLs/hosts/ports", () => {
    const { container, rerender } = render(<MockupCompareView {...props({ changedCount: 1 })} />);
    expect(screen.getByText("1 change")).toBeTruthy();
    expect(container.textContent ?? "").not.toMatch(/https?:|lens-mockups\.invalid|localhost|127\.0\.0\.1/);

    rerender(<MockupCompareView {...props({ changedCount: 3 })} />);
    expect(screen.getByText("3 changes")).toBeTruthy();

    rerender(<MockupCompareView {...props({ changedCount: 0 })} />);
    expect(screen.queryByText(/change/)).toBeNull();
  });

  it("renders version selectors when more than 2 options exist and calls onSelectId", () => {
    const onSelectLeft = vi.fn();
    const onSelectRight = vi.fn();
    const options = [
      { id: "1", label: "v1" },
      { id: "2", label: "v2" },
      { id: "3", label: "v3" },
    ];
    render(
      <MockupCompareView
        {...props({
          left: pane({ label: "v1", options, selectedId: "1", onSelectId: onSelectLeft }),
          right: pane({
            label: "v3",
            url: "https://lens-mockups.invalid/t2/a.html",
            options,
            selectedId: "3",
            onSelectId: onSelectRight,
          }),
        })}
      />,
    );

    const leftSelect = screen.getByLabelText("Compare left version") as HTMLSelectElement;
    const rightSelect = screen.getByLabelText("Compare right version") as HTMLSelectElement;
    expect(leftSelect.value).toBe("1");
    expect(rightSelect.value).toBe("3");

    fireEvent.change(leftSelect, { target: { value: "2" } });
    fireEvent.change(rightSelect, { target: { value: "2" } });
    expect(onSelectLeft).toHaveBeenCalledWith("2");
    expect(onSelectRight).toHaveBeenCalledWith("2");
  });

  it("exits on Escape inside the compare canvas while ignoring modified or select-targeted Escape", () => {
    const onExit = vi.fn();
    const options = [
      { id: "1", label: "v1" },
      { id: "2", label: "v2" },
      { id: "3", label: "v3" },
    ];
    const { container } = render(
      <MockupCompareView
        {...props({
          left: pane({ label: "v1", options, selectedId: "1", onSelectId: vi.fn() }),
          onExit,
        })}
      />,
    );

    const canvas = container.querySelector(".mockups-compare-canvas")!;
    fireEvent.keyDown(screen.getByLabelText("Compare left version"), { key: "Escape" });
    expect(onExit).not.toHaveBeenCalled();

    fireEvent.keyDown(canvas, { key: "Escape", ctrlKey: true });
    expect(onExit).not.toHaveBeenCalled();

    fireEvent.keyDown(canvas, { key: "Escape" });
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it("renders per-pane loading and error states honestly", () => {
    render(
      <MockupCompareView
        {...props({
          left: pane({ status: "loading", url: null, partition: null }),
          right: pane({ status: "error", url: null, partition: null, errorMessage: "Disk read failed" }),
        })}
      />,
    );

    expect(screen.getByRole("status").textContent).toBe("Opening mock-up…");
    expect(screen.getByRole("alert").textContent).toBe("Disk read failed");
  });
});
