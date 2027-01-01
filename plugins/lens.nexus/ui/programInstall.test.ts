// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NexusUi } from "./runtime";
import { disposeInstaller, installEvent, useProgramInstall, type InstallJob } from "./programInstall";

const status = { connected: true, gatewayUrl: "http://localhost:19999", sourceGeneration: "first" };
const scope = { expectedGatewayUrl: status.gatewayUrl, expectedSourceGeneration: status.sourceGeneration };
const job: InstallJob = { jobId: "step1", revision: 1, kind: "claude", state: "downloading", doneBytes: 2, totalBytes: null };
const login = { ...job, revision: 2, state: "signing_in" as const, signIn: { url: "https://claude.ai/login?state=private", code: "manual" } };
const ready = { ...job, state: "ready" as const, revision: 4 };
const inventory = (...jobs: InstallJob[]) => ({ harnesses: [{kind:"claude", supported:true}], jobs });
const contexts: NexusUi[] = [];
function setup() {
  const snapshot = { status: { ...status }, errors: {} };
  const invoke = vi.fn().mockResolvedValue(inventory());
  const ui = { ctx: { backend: { invoke } }, store: { getSnapshot: () => snapshot } } as unknown as NexusUi;
  contexts.push(ui);
  const open = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal("lensElectron", { openExternal: open });
  const mount = () => renderHook(() => useProgramInstall(ui, true));
  const event = (job: InstallJob) => installEvent(ui, { gatewayUrl: status.gatewayUrl, job });
  return { snapshot, mount, open, invoke, event };
}
afterEach(() => {
  cleanup();
  for (const ui of contexts.splice(0)) disposeInstaller(ui);
  document.documentElement.removeAttribute("data-lens-mobile");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps one job on leaving, opens sign-in only when asked, hands off the latest queued edit once", async () => {
  const f = setup();
  const first = f.mount();
  await act(async () => {});
  expect(f.invoke).toHaveBeenCalledWith("harness_installations", scope);
  f.invoke.mockResolvedValueOnce(job);
  await act(async () => {
    first.result.current.start("codex");
    first.result.current.start("claude");
    first.result.current.start("claude");
  });
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.invoke).toHaveBeenLastCalledWith("harness_install_action", { ...scope, action:"start", kind:"claude" });
  act(() => { first.result.current.setText("one"); first.result.current.queue(); });
  first.unmount();
  f.invoke.mockResolvedValue(inventory(login));
  await act(async () => f.event(login));
  const { result } = f.mount();
  await act(async () => {});
  expect(result.current.job?.signInCode).toBe("manual");
  expect(JSON.stringify(result.current)).not.toContain("private");
  expect(result.current.pageUrl?.()).toBeNull();
  expect(result.current.signInLink?.()).toBe(login.signIn.url);
  expect(f.open).not.toHaveBeenCalled();
  expect(result.current.opened).toBeUndefined();
  await act(async () => result.current.reopen());
  expect(f.open).toHaveBeenCalledExactlyOnceWith(login.signIn.url);
  expect(result.current.opened).toBe(true);
  await act(async () => f.event({ ...login, revision: 3 }));
  expect(f.open).toHaveBeenCalledTimes(1);
  await act(async () => result.current.reopen());
  expect(f.open).toHaveBeenCalledTimes(2);
  act(() => result.current.setText("two"));
  f.invoke.mockResolvedValueOnce(ready);
  await act(async () => result.current.submitCode(" answer "));
  expect(f.invoke).toHaveBeenLastCalledWith("harness_install_action", { ...scope, action:"code", kind:"claude", jobId:job.jobId, code:"answer" });
  act(() => {
    expect(result.current.consumeReady()).toEqual({kind:"claude", text:"two", queued:true});
    expect(result.current.consumeReady()).toBeNull();
  });
});

it("does not open a sign-in page by itself for a job another window asked for", async () => {
  const f = setup();
  f.invoke.mockResolvedValue(inventory(login));
  const { result } = f.mount();
  await act(async () => {});
  expect(result.current.job?.state).toBe("signing_in");
  expect(result.current.opened).toBeUndefined();
  expect(f.open).not.toHaveBeenCalled();
  f.open.mockRejectedValueOnce(new Error("no browser"));
  await act(async () => result.current.reopen());
  expect(result.current.opened).toBe(false);
});

it("ignores late answers and stale controls after replacement of the operator on the same Gateway", async () => {
  const f = setup();
  const { result, rerender } = f.mount();
  await act(async () => {});
  const old = result.current;
  f.invoke.mockResolvedValueOnce(login);
  await act(async () => { old.start("claude"); f.snapshot.status.sourceGeneration = "next"; });
  old.start("claude");
  expect(f.invoke.mock.calls.filter(([command]) => command === "harness_install_action")).toHaveLength(1);
  expect(f.invoke).toHaveBeenLastCalledWith("harness_installations", { ...scope, expectedSourceGeneration: "next" });
  expect(f.open).not.toHaveBeenCalled();
  rerender();
  await act(async () => {});
  expect(result.current.job).toBeNull();
});

it("never resends an uncertain mutation, fetches the failure and retries just its job", async () => {
  const f = setup();
  const { result } = f.mount();
  await act(async () => {});
  f.invoke.mockRejectedValueOnce(new Error("secret")).mockResolvedValue(inventory({ ...job, state:"failed", revision:3 }));
  await act(async () => result.current.start("claude"));
  expect(f.invoke).toHaveBeenCalledTimes(3);
  expect(result.current.job?.state).toBe("failed");
  act(() => result.current.setText("keep"));
  f.invoke.mockResolvedValueOnce(ready);
  await act(async () => result.current.retry());
  expect(f.invoke).toHaveBeenLastCalledWith("harness_install_action", { ...scope, action:"retry", jobId:job.jobId, kind:"claude" });
  expect(result.current.text).toBe("keep");
  expect(result.current.queued).toBe(false);
});

it("does not roll back a newer state on delayed progress, and stops the exact download", async () => {
  const f = setup();
  f.invoke.mockResolvedValueOnce(inventory(job));
  const { result } = f.mount();
  await act(async () => {});
  f.event({ ...job, revision:0 });
  expect(f.invoke).toHaveBeenCalledTimes(1);
  f.invoke.mockResolvedValueOnce({ ...job, state:"cancelled", revision:2 });
  await act(async () => result.current.cancel());
  expect(f.invoke).toHaveBeenLastCalledWith("harness_install_action", { ...scope, action:"cancel", jobId:job.jobId, kind:"claude" });
  expect(result.current.job).toBeNull();
});

it.each(["https://user:pw@claude.ai/", "http://claude.ai", "file:///tmp/test"])(
  "refuses an unsafe sign-in destination %s", async url => {
    const f = setup();
    f.invoke.mockResolvedValue(inventory({ ...login, signIn: { url } } as InstallJob));
    const { result } = f.mount();
    await act(async () => {});
    result.current.reopen();
    expect(f.open).not.toHaveBeenCalled();
    expect(result.current.error).toMatch(/verified/);
  },
);

it("phones see only public progress and cannot invoke, navigate or take the message", async () => {
  document.documentElement.setAttribute("data-lens-mobile", "");
  const f = setup();
  const { result } = f.mount();
  act(() => f.event({ ...login, output: "private output" }));
  expect(result.current.job?.state).toBe("signing_in");
  expect(JSON.stringify(result.current)).not.toContain("manual");
  expect(JSON.stringify(result.current)).not.toContain("private output");
  result.current.start("claude");
  result.current.submitCode("code");
  result.current.reopen();
  act(() => f.event(ready));
  expect(result.current.consumeReady()).toBeNull();
  expect(f.invoke).not.toHaveBeenCalled();
  expect(f.open).not.toHaveBeenCalled();
});

it("distinguishes a pending or failed inventory, an empty support list and an older Gateway", async () => {
  const f = setup();
  f.invoke.mockRejectedValueOnce(new Error("private"));
  const { result } = f.mount();
  expect(result.current.available).toBeUndefined();
  await act(async () => {});
  expect(result.current.available).toBeUndefined();
  expect(result.current.error).not.toContain("private");
  f.invoke.mockResolvedValueOnce({ harnesses: [], jobs: [] });
  await act(async () => result.current.refresh());
  expect(result.current.available).toBe(true);
  f.invoke.mockResolvedValueOnce(null);
  await act(async () => result.current.refresh());
  expect(result.current.available).toBe(false);
});

it.each(["claude.com","login.any-program.example"])("offers the page of %s and cancels while signing in", async host => {
  const f = setup();
  const url = `https://${host}/login`;
  f.invoke.mockResolvedValue(inventory({ ...login, signIn: { url, code: "manual" } } as typeof login));
  const {result} = f.mount();
  await act(async () => {});
  expect(result.current.signInLink?.()).toBe(url);
  expect(f.open).not.toHaveBeenCalled();
  f.invoke.mockResolvedValueOnce({...job, revision:3, state:"cancelled"});
  await act(async () => result.current.cancel());
  expect(result.current.job).toBeNull();
  expect(f.invoke).toHaveBeenLastCalledWith("harness_install_action", {...scope,kind:"claude",action:"cancel",jobId:"step1"});
});

it("polls a local phased install every 300 ms, projects only progress and stops on ready", async () => {
  vi.useFakeTimers();
  const f = setup();
  const progress = { ...job, phase: "downloading" as const, percent: 45.5, version: "2.6.7", output: "Downloading OpenCode", details: { log: "raw output" } };
  f.invoke.mockResolvedValueOnce(inventory(progress))
    .mockResolvedValueOnce(inventory({ ...progress, revision: 2, state: "checking", phase: "installing", percent: null }))
    .mockResolvedValueOnce(inventory({ ...progress, revision: 3, state: "checking", phase: "finding", percent: null }))
    .mockResolvedValueOnce(inventory(ready));
  const { result } = f.mount();
  await act(async () => {});
  expect(result.current.job).toMatchObject({ phase: "downloading", percent: 45.5, version: "2.6.7", output: "Downloading OpenCode" });
  expect(JSON.stringify(result.current.job)).not.toContain("raw output");
  await act(async () => { await vi.advanceTimersByTimeAsync(299); });
  expect(f.invoke).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(result.current.job?.phase).toBe("installing");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(result.current.job?.phase).toBe("finding");
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  expect(result.current.job?.state).toBe("ready");
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(f.invoke).toHaveBeenCalledTimes(4);
});

it("keeps the slower safety poll for legacy jobs", async () => {
  vi.useFakeTimers();
  const f = setup();
  f.invoke.mockResolvedValue(inventory(job));
  f.mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
  expect(f.invoke).toHaveBeenCalledTimes(1);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(f.invoke).toHaveBeenCalledTimes(2);
});

it("surfaces an error after 8 seconds when inventory does not answer", async () => {
  vi.useFakeTimers();
  const f = setup();
  f.invoke.mockReturnValue(new Promise(() => {}));
  const { result } = f.mount();
  expect(result.current.error).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(7999); });
  expect(result.current.error).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(result.current.error).toBe("Could not check this computer right now.");
});

it("surfaces an error instead of waiting forever when a connected local source lacks sourceGeneration, and recheck refreshes status and recovers", async () => {
  vi.useFakeTimers();
  const f = setup();
  Reflect.deleteProperty(f.snapshot.status, "sourceGeneration");
  const refreshStore = vi.fn(async () => {});
  const ui = {
    ctx: { backend: { invoke: f.invoke } },
    store: { getSnapshot: () => f.snapshot, refresh: refreshStore },
  } as unknown as NexusUi;
  contexts.push(ui);
  const { result, rerender } = renderHook(() => useProgramInstall(ui, true));
  await act(async () => { await vi.advanceTimersByTimeAsync(2499); });
  expect(f.invoke).not.toHaveBeenCalled();
  expect(result.current.error).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(result.current.error).toBe("Could not check this computer right now.");
  // Explicit recheck clears error, requests fresh status, and re-arms the 2.5s timer.
  await act(async () => { result.current.recheck?.(); });
  expect(refreshStore).toHaveBeenCalledTimes(1);
  expect(result.current.error).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(result.current.error).toBe("Could not check this computer right now.");
  // When fresh status arrives with a generation, retry invokes harness_installations under it.
  refreshStore.mockImplementationOnce(async () => {
    Object.assign(f.snapshot.status, { sourceGeneration: "recovered-gen" });
  });
  await act(async () => { result.current.recheck?.(); });
  expect(refreshStore).toHaveBeenCalledTimes(2);
  rerender();
  await act(async () => {});
  expect(f.invoke).toHaveBeenCalledWith("harness_installations", {
    expectedGatewayUrl: status.gatewayUrl,
    expectedSourceGeneration: "recovered-gen",
  });
  expect(result.current.available).toBe(true);
  expect(result.current.error).toBeNull();
});

it("uses bridge://local for local program checks even when status.gatewayUrl resolved to an unregistered loopback Gateway", async () => {
  const bridgeStatus = {
    connected: true,
    recordingMode: "bridge" as const,
    gatewayUrl: "http://127.0.0.1:4100",
    localGatewayUrl: "http://127.0.0.1:4100",
    sourceGeneration: "dd28703658b04c54a98ef57d3724afaa",
  };
  const snapshot = { status: bridgeStatus, errors: {} };
  const invoke = vi.fn().mockResolvedValue(inventory());
  const ui = { ctx: { backend: { invoke } }, store: { getSnapshot: () => snapshot } } as unknown as NexusUi;
  contexts.push(ui);
  const { result } = renderHook(() => useProgramInstall(ui, true));
  await act(async () => {});
  expect(invoke).toHaveBeenCalledWith("harness_installations", {
    expectedGatewayUrl: "bridge://local",
    expectedSourceGeneration: "dd28703658b04c54a98ef57d3724afaa",
  });
  expect(result.current.available).toBe(true);
  expect(result.current.error).toBeNull();
  invoke.mockResolvedValueOnce(job);
  await act(async () => { result.current.start("claude"); });
  expect(invoke).toHaveBeenLastCalledWith("harness_install_action", {
    expectedGatewayUrl: "bridge://local",
    expectedSourceGeneration: "dd28703658b04c54a98ef57d3724afaa",
    kind: "claude",
    action: "start",
  });
  invoke.mockResolvedValueOnce(inventory(login));
  await act(async () => { installEvent(ui, { gatewayUrl: "bridge://local", job: login }); });
  expect(result.current.job?.state).toBe("signing_in");
});

it("waits without showing an error while a cold status read is still in flight", async () => {
  vi.useFakeTimers();
  const bridgeStatus = {
    connected: true,
    recordingMode: "bridge" as const,
    gatewayUrl: "bridge://local",
  };
  const snapshot: { status: Record<string, unknown>; errors: Record<string, unknown> } = {
    status: { ...bridgeStatus },
    errors: {},
  };
  const store = { getSnapshot: () => snapshot, statusInFlight: true };
  const invoke = vi.fn().mockResolvedValue(inventory());
  const ui = { ctx: { backend: { invoke } }, store } as unknown as NexusUi;
  contexts.push(ui);
  const { result, rerender } = renderHook(() => useProgramInstall(ui, true));
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(result.current.error).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
  expect(result.current.error).toBeNull();
  // When the in-flight status read arrives with sourceGeneration, inventory runs cleanly with zero flash.
  store.statusInFlight = false;
  snapshot.status = { ...bridgeStatus, sourceGeneration: "arrived-late" };
  rerender();
  await act(async () => {});
  expect(invoke).toHaveBeenCalledWith("harness_installations", {
    expectedGatewayUrl: "bridge://local",
    expectedSourceGeneration: "arrived-late",
  });
  expect(result.current.error).toBeNull();
  expect(result.current.available).toBe(true);
});
