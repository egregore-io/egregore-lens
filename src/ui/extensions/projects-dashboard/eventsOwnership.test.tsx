// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import {
  USAGE_STRIP_STORAGE_KEY,
  saveUsageStripPreference,
  useUsageStripPreference,
} from "@/ports/usage/UsagePort";
import { requestProjectsHomeRefresh } from "@/ui/extensions/host";
import {
  saveUsageStripPreference as saveFromUsageUi,
  useUsageStripPreference as useFromUsageUi,
} from "./usage/usageStripPreferences";

function UsageStripConsumer({ label, fromUi }: { label: string; fromUi?: boolean }) {
  const keys = fromUi ? useFromUsageUi() : useUsageStripPreference();
  return <div data-testid={label}>{keys ? keys.join(",") : "default"}</div>;
}

describe("ownership of Projects refresh and usage strip preference updates", () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    window.localStorage.removeItem(USAGE_STRIP_STORAGE_KEY);
  });

  it("propagates usage strip preference changes across surfaces via UsagePort without window.dispatchEvent", () => {
    const dispatchSpy = vi.spyOn(window, "dispatchEvent");
    try {
      render(
        <>
          <UsageStripConsumer label="rail" />
          <UsageStripConsumer label="editor" fromUi />
        </>,
      );

      expect(screen.getByTestId("rail").textContent).toBe("default");
      expect(screen.getByTestId("editor").textContent).toBe("default");

      act(() => {
        expect(saveFromUsageUi(["claude:1", "codex:2"])).toBe(true);
      });

      expect(screen.getByTestId("rail").textContent).toBe("claude:1,codex:2");
      expect(screen.getByTestId("editor").textContent).toBe("claude:1,codex:2");
      expect(dispatchSpy).not.toHaveBeenCalled();

      // Updating directly through UsagePort reaches both surfaces as well.
      act(() => {
        expect(saveUsageStripPreference(["agy:1"])).toBe(true);
      });

      expect(screen.getByTestId("rail").textContent).toBe("agy:1");
      expect(screen.getByTestId("editor").textContent).toBe("agy:1");
      expect(dispatchSpy).not.toHaveBeenCalled();
    } finally {
      dispatchSpy.mockRestore();
    }
  });

  it("still updates usage strip subscribers on cross-window storage events and fails closed on storage errors", () => {
    render(<UsageStripConsumer label="rail" />);
    expect(screen.getByTestId("rail").textContent).toBe("default");

    window.localStorage.setItem(USAGE_STRIP_STORAGE_KEY, JSON.stringify(["glm:1", "invalid:9"]));
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: USAGE_STRIP_STORAGE_KEY }));
    });
    expect(screen.getByTestId("rail").textContent).toBe("glm:1");

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("QuotaExceededError");
    });
    try {
      expect(saveUsageStripPreference(["claude:1"])).toBe(false);
    } finally {
      setItemSpy.mockRestore();
    }
  });

  it("routes intentional Projects Home local window invalidation through the host seam", () => {
    const onProjects = vi.fn();
    const onSessions = vi.fn();
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjects);
    window.addEventListener("lens:sessions-refresh", onSessions);
    try {
      requestProjectsHomeRefresh();
      expect(onProjects).toHaveBeenCalledTimes(1);
      expect(onSessions).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, onProjects);
      window.removeEventListener("lens:sessions-refresh", onSessions);
    }
  });
});
