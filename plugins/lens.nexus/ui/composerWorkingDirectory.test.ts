import { describe, expect, it } from "vitest";
import { buildComposerWorkingDirectory } from "./composerWorkingDirectory";
import type { RuntimeSnapshotRow } from "./runtimeSnapshot";
import { createRuntimeSnapshotState, reduceRuntimeSnapshotState } from "./runtimeSnapshotState";

const binding = { gatewayUrl: "http://gateway", agentId: "a_agent", runtimeId: "s_agent" };
const envelope = { gatewayUrl: binding.gatewayUrl, agentId: binding.agentId,
  connectionGeneration: 1, subscriptionId: "watch" };
const runtime: RuntimeSnapshotRow = { agentId: binding.agentId, runtimeId: binding.runtimeId,
  harness: "codex", cwd: "/work/actual-folder", presence: "online", active: true, startedAt: 1 };
const unavailable = { path: null, status: "unavailable" };

function frame(runtimes: RuntimeSnapshotRow[], sequence = 1) {
  return { ...envelope, kind: "frame", frame: {
    t: "runtime.snapshot", subscriptionId: envelope.subscriptionId,
    agentId: binding.agentId, sequence, runtimes,
  } };
}

function ready(runtimes = [runtime]) {
  const connecting = reduceRuntimeSnapshotState(createRuntimeSnapshotState(binding),
    { ...envelope, kind: "connecting" });
  return reduceRuntimeSnapshotState(connecting, frame(runtimes));
}

describe("composer working directory projection", () => {
  it("reports the exact bound runtime's unmodified path", () => {
    const state = ready([{ ...runtime, runtimeId: "s_other", cwd: "/work/other" }, runtime]);
    expect(buildComposerWorkingDirectory(state, true)).toEqual({ path: runtime.cwd, status: "reported" });
  });

  it("uses a newer authoritative snapshot's path", () => {
    const state = reduceRuntimeSnapshotState(ready(), frame([{ ...runtime, cwd: "/work/new-folder" }], 2));
    expect(buildComposerWorkingDirectory(state, true)).toEqual({ path: "/work/new-folder", status: "reported" });
  });

  it("does not infer a folder from a missing snapshot or missing exact runtime", () => {
    expect(buildComposerWorkingDirectory(undefined, true)).toEqual(unavailable);
    expect(buildComposerWorkingDirectory(ready([]), true)).toEqual(unavailable);
    expect(buildComposerWorkingDirectory(ready([{ ...runtime, runtimeId: "s_other" }]), true)).toEqual(unavailable);
  });

  it.each([undefined, "", " \t\n"])("hides missing or blank cwd (%j)", cwd => {
    expect(buildComposerWorkingDirectory(ready([{ ...runtime, cwd }]), true)).toEqual(unavailable);
  });

  it("does not trim significant path characters", () => {
    const cwd = "/work/folder with trailing space ";
    expect(buildComposerWorkingDirectory(ready([{ ...runtime, cwd }]), true)).toEqual({ path: cwd, status: "reported" });
  });

  it("hides retained cwd when the gateway is disconnected", () => {
    expect(buildComposerWorkingDirectory(ready(), false)).toEqual(unavailable);
  });

  it.each(["disconnected", "unavailable", "awaitingSnapshot"] as const)("hides retained cwd in %s", phase => {
    expect(buildComposerWorkingDirectory({ ...ready(), phase }, true)).toEqual(unavailable);
  });

  it("hides retained cwd when the watch is closed", () => {
    expect(buildComposerWorkingDirectory({ ...ready(), closed: true }, true)).toEqual(unavailable);
  });

  it.each(["gatewayUrl", "agentId"] as const)("does not admit a frame from another %s", field => {
    const connecting = reduceRuntimeSnapshotState(createRuntimeSnapshotState(binding),
      { ...envelope, kind: "connecting" });
    const state = reduceRuntimeSnapshotState(connecting, { ...frame([runtime]), [field]: "other-owner" });
    expect(buildComposerWorkingDirectory(state, true)).toEqual(unavailable);
  });
});
