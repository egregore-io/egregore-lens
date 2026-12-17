// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_EXPERIMENTAL_SETTINGS,
  readExperimentalSettings,
  subscribeExperimentalSettings,
  writeExperimentalSettings,
} from "./experimentalSettings";

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
  writeExperimentalSettings(DEFAULT_EXPERIMENTAL_SETTINGS);
  window.localStorage.clear();
});

describe("experimental settings: what readers see after a write", () => {
  it("a saved write is what readers read, and they are told", () => {
    const listener = vi.fn();
    const stop = subscribeExperimentalSettings(listener);
    writeExperimentalSettings({ ...DEFAULT_EXPERIMENTAL_SETTINGS, editorPreview: true, editorVim: true });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(readExperimentalSettings().editorVim).toBe(true);
    stop();
  });

  it("if saving fails, readers still see the new value (an opt-out takes effect now), not the old stored one", () => {
    writeExperimentalSettings({ ...DEFAULT_EXPERIMENTAL_SETTINGS, editorPreview: true, editorVim: true });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    const seen: boolean[] = [];
    const stop = subscribeExperimentalSettings(() => seen.push(readExperimentalSettings().editorVim));
    writeExperimentalSettings({ ...DEFAULT_EXPERIMENTAL_SETTINGS, editorPreview: true, editorVim: false });
    expect(seen).toEqual([false]);
    expect(readExperimentalSettings().editorVim).toBe(false);
    stop();
  });

  it("once a later save succeeds, the stored value is read again", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("QuotaExceededError");
    });
    writeExperimentalSettings({ ...DEFAULT_EXPERIMENTAL_SETTINGS, editorPreview: true });
    expect(readExperimentalSettings().editorPreview).toBe(true);
    setItem.mockRestore();
    writeExperimentalSettings({ ...DEFAULT_EXPERIMENTAL_SETTINGS, editorPreview: false });
    window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ editorPreview: true }));
    expect(readExperimentalSettings().editorPreview).toBe(true);
  });
});

describe("design run reader switch (rollback)", () => {
  it("is on unless explicitly turned off", () => {
    expect(readExperimentalSettings().designRuns).toBe(true);
    window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ designRuns: false }));
    expect(readExperimentalSettings().designRuns).toBe(false);
    window.localStorage.setItem("lens.experimental.v1", JSON.stringify({ designRuns: "no" }));
    expect(readExperimentalSettings().designRuns).toBe(true);
  });
});
