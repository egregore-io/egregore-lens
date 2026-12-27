// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { InstallController, InstallJob } from "../programInstall";
import { installProgress, ProgramInstall } from "./ProgramInstall";
import { Rosette } from "./Rosette";

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const download: InstallJob = {
  jobId: "test", revision: 1, state: "downloading", kind: "claude",
  doneBytes: 38_000_000, totalBytes: 92_000_000,
};

function fixture(job: InstallJob | null = null) {
  const install: InstallController = {
    harnesses: [
      { kind: "opencode", supported: true }, { kind: "claude", supported: false },
      { kind: "codex", supported: true }, { kind: "agy", supported: true },
    ],
    job, busy: false, remote: false, error: null, text: "", queued: false,
    start: vi.fn(), cancel: vi.fn(), retry: vi.fn(), submitCode: vi.fn(), reopen: vi.fn(),
    chooseAnother: vi.fn(), setText: vi.fn(), queue: vi.fn(), consumeReady: vi.fn(), refresh: vi.fn(),
  };
  return install;
}

it("offers programs including unsupported choices, in display order, without picking for the user", async () => {
  const install = fixture();
  render(<ProgramInstall name="Willa" install={install} />);
  expect(screen.getByRole("status").textContent).toContain("What do you like to use?");
  fireEvent.keyDown(screen.getByRole("button", { name: "Choose one" }), { key: "ArrowDown" });
  const options = await screen.findAllByRole("menuitem");
  expect(options.map(o => o.textContent)).toEqual(["AntigravityGoogle", "Claude CodeAnthropic", "CodexOpenAI, ChatGPT", "OpenCodeAny model"]);
  expect(install.start).not.toHaveBeenCalled();
  fireEvent.click(options[2]);
  expect(install.start).toHaveBeenCalledExactlyOnceWith("codex");
});

it("shows real progress, hides unknown totals and allows cancelling throughout installation", () => {
  const install = fixture(download);
  const { rerender } = render(<ProgramInstall name="Willa" install={install} />);
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("41");
  expect(screen.getByText("Downloading, 38 of 92 MB")).toBeTruthy();
  fireEvent.click(screen.getByText("Cancel"));
  expect(install.cancel).toHaveBeenCalledOnce();
  const unknown = { ...download, totalBytes: null };
  rerender(<ProgramInstall name="Willa" install={{ ...install, job: unknown }} />);
  expect(screen.getByRole("progressbar").hasAttribute("aria-valuenow")).toBe(false);
  expect(screen.getByText("Downloading, 38 MB")).toBeTruthy();
  expect(installProgress(unknown)).toBe(installProgress(null));
  expect(installProgress(download)).toBeGreaterThan(installProgress(unknown));
  rerender(<ProgramInstall name="Willa" install={{ ...install, job: { ...download, state: "checking" } }} />);
  expect(screen.getByText("Checking that it works")).toBeTruthy();
  fireEvent.click(screen.getByText("Cancel"));
  expect(install.cancel).toHaveBeenCalledTimes(2);
});

it("reopens the browser on request and submits a pasted code only on Done", () => {
  const install = { ...fixture({ ...download, state: "signing_in" }), signInLink: () => "https://login.example/?state=private" };
  render(<ProgramInstall name="Willa" install={install} />);
  expect(screen.getByText(/never sees your password/)).toBeTruthy();
  fireEvent.click(screen.getByText("Choose another"));
  expect(install.cancel).toHaveBeenCalledOnce();
  expect(install.reopen).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Open in browser"));
  expect(install.reopen).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByText("The page gave me a code"));
  fireEvent.change(screen.getByLabelText("Code from the page"), { target: { value: "  abc  " } });
  expect(install.submitCode).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Done"));
  expect(install.submitCode).toHaveBeenCalledExactlyOnceWith("abc");
});

it("shows the program name and measured percentage without inventing a byte count", () => {
  const job: InstallJob = { ...download, kind: "opencode", phase: "preparing", version: "2.6.7", doneBytes: 0, totalBytes: null };
  const install = fixture(job);
  const { rerender } = render(<ProgramInstall name="Willa" install={install} />);
  expect(screen.getByRole("status").textContent).toContain("Getting OpenCode ready");
  expect(screen.getByRole("status").textContent).not.toContain("2.6.7");
  expect(screen.getByText("Downloading")).toBeTruthy();
  expect(screen.queryByText(/MB|%/)).toBeNull();
  const progress: InstallJob = { ...job, phase: "downloading", percent: 37.5 };
  rerender(<ProgramInstall name="Willa" install={{ ...install, job: progress }} />);
  expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("37");
  expect(screen.getByText("Downloading, 37%")).toBeTruthy();
  expect(screen.queryByText(/MB/)).toBeNull();
  expect(installProgress(progress)).toBeGreaterThan(installProgress(job));
  rerender(<ProgramInstall name="Willa" install={{ ...install, job: { ...progress, phase: "installing", state: "checking", percent: null } }} />);
  expect(screen.getByText("Installing")).toBeTruthy();
  expect(screen.queryByText(/MB|%/)).toBeNull();
  expect(screen.getByText("Cancel")).toBeTruthy();
});

it("keeps output collapsed until opened and shows each phase through final discovery", () => {
  const job: InstallJob = { ...download, phase: "checking", state: "checking", output: "Verifying download" };
  const install = fixture(job);
  const { rerender } = render(<ProgramInstall name="Willa" install={install} />);
  expect(screen.getByText("Checking the download")).toBeTruthy();
  expect(screen.getByRole("progressbar").hasAttribute("aria-valuenow")).toBe(false);
  const toggle = screen.getByText("Show what is happening");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("log")).toBeNull();
  fireEvent.click(toggle);
  expect(screen.getByText("Hide what is happening").getAttribute("aria-expanded")).toBe("true");
  const log = screen.getByRole("log");
  Object.defineProperties(log, { scrollHeight: { value: 200 }, clientHeight: { value: 80 } });
  const finding: InstallJob = { ...job, phase: "finding", output: "Looking for OpenCode" };
  rerender(<ProgramInstall name="Willa" install={{ ...install, job: finding }} />);
  expect(screen.getByText("Finding it on your computer")).toBeTruthy();
  expect(log.textContent).toBe("Looking for OpenCode");
  expect(log.scrollTop).toBe(200);
  log.scrollTop = 20;
  fireEvent.scroll(log);
  rerender(<ProgramInstall name="Willa" install={{ ...install, job: { ...finding, state: "failed", output: "Download failed" } }} />);
  expect(screen.getByRole("log").scrollTop).toBe(20);
  rerender(<ProgramInstall name="Willa" install={{ ...install, job: finding }} />);
  fireEvent.click(screen.getByText("Cancel"));
  expect(install.cancel).toHaveBeenCalledOnce();
  rerender(<ProgramInstall name="Willa" install={{ ...install, job: { ...finding, state: "ready" } }} />);
  expect(screen.getByText("Finding it on your computer")).toBeTruthy();
  expect(screen.queryByText("Cancel")).toBeNull();
  expect(screen.getByRole("log")).toBe(log);
  rerender(<ProgramInstall name="Willa" install={{ ...install, job: { ...finding, kind: "codex" } }} />);
  expect(screen.queryByRole("log")).toBeNull();
});

it("retries the failed step with a single plain sentence and no raw output", () => {
  const failed = { ...download, state: "failed" as const, reason: "No connection.", details: { log: "stderr: exit 1" } };
  const install = fixture(failed);
  render(<ProgramInstall name="Willa" install={install} />);
  expect(screen.getByRole("alert").textContent).toBe("No connection.");
  expect(screen.queryByText(/Details|stderr|exit 1/)).toBeNull();
  fireEvent.click(screen.getByText("Try again"));
  expect(install.retry).toHaveBeenCalledOnce();
  expect(install.start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Choose another"));
  expect(install.chooseAnother).toHaveBeenCalledOnce();
});

it("keeps paired clients read only and hides local details and codes", () => {
  const install = { ...fixture({ ...download, output: "private output" }), remote: true };
  const { rerender } = render(<ProgramInstall name="Willa" install={install} />);
  expect(screen.getByRole("progressbar")).toBeTruthy();
  expect(screen.getByText("Finish this on your computer.")).toBeTruthy();
  expect(screen.queryByText(/Show what is happening|private output/)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
  rerender(<ProgramInstall name="Willa" install={{ ...install, job: { ...download, state: "signing_in", signInCode: "abc" } }} />);
  expect(screen.queryByText(/abc/)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

it("draws only measured Rosette lines without animation for reduced motion", () => {
  vi.stubGlobal("CanvasRenderingContext2D", class {});
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const frame = vi.fn();
  vi.stubGlobal("requestAnimationFrame", frame);
  const stroke = vi.fn();
  const ctx = {
    save() {}, restore() {}, setTransform() {}, resetTransform() {}, clearRect() {}, fillRect() {},
    createLinearGradient: () => ({ addColorStop() {} }), beginPath() {}, lineTo() {}, stroke, drawImage() {},
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 600));
  const mark = (progress?: number) => <Rosette kind="claude" flow duration={1000} progress={progress} />;
  const { rerender } = render(mark(installProgress(null)));
  expect(stroke).toHaveBeenCalledTimes(9);
  stroke.mockClear();
  rerender(mark(installProgress(download)));
  expect(stroke).toHaveBeenCalledTimes(Math.round(64 * installProgress(download)));
  stroke.mockClear();
  rerender(mark());
  expect(stroke).toHaveBeenCalledTimes(64);
  expect(frame).not.toHaveBeenCalled();
});

it("offers the maker only after a failed manual retry and never for a network error", () => {
  const install = fixture({...download, state:"failed"});
  const {rerender} = render(<ProgramInstall name="Willa" install={install} />);
  expect(screen.queryByText(/maker’s site/)).toBeNull();
  rerender(<ProgramInstall name="Willa" install={{...install, retried:true}} />);
  expect(screen.getAllByText(/maker’s site/)).toHaveLength(1);
  rerender(<ProgramInstall name="Willa" install={{...install, retried:true,
    job:{...download,state:"failed",reason:"Check your internet connection."}}} />);
  expect(screen.queryByText(/maker’s site/)).toBeNull();
});
