import { describe, expect, it, vi } from "vitest";
import { describeCompaction, describeHarnessNotice, describeSlashCommand, describeSystemNotice, makeDescribeSignal } from "./chatRowEvents";
import { AGENT_ID, AGENT_SHAPE_A, reminder, taskNotification } from "./harnessNoticeFixtures";
import { SETUP_STEP } from "./firstMessage";

const row = (content: string, metadata: Record<string, unknown> = {}) => ({ content, metadata, timestamp: 1 });
const task = (summary: string, status = "completed", result = "All **good**.") => describeHarnessNotice(row(taskNotification("t1", summary, status, result)))![0]!;

describe("a background task", () => {
  it("is told by its name, without a word when it went well", () => {
    expect(task('Agent "Check the rail" finished')).toMatchObject({ kind: "helper", name: "Check the rail", text: "All **good**.", starts: true });
    expect(task('Agent "Check the rail" finished').says).toBeUndefined();
    const command = task('Background command "Pack it" completed (exit code 0)');
    expect(command).toMatchObject({ kind: "command", name: "Pack it" });
    expect([command.says, command.state]).toEqual([undefined, undefined]);
  });
  it("shows no ids among its facts", () => {
    expect(task('Agent "Check the rail" finished').facts!.filter(([label]) => /\bid\b/.test(label))).toEqual([]);
  });
  it("is not finished while it waits for its own work", () => {
    expect(task('Agent "Build it" is waiting on its own background work')).toMatchObject({ state: "running", says: "still at work" });
  });
  it("says when it failed or was stopped", () => {
    expect(task('Background command "Pack it" failed with exit code 1', "failed")).toMatchObject({ state: "failed", says: "failed with exit code 1" });
    expect(task('Agent "Check it" was stopped by the person', "killed")).toMatchObject({ state: "stopped", says: "stopped by the person" });
    expect(task('Agent "Check it"', "failed")).toMatchObject({ state: "failed", says: "failed" });
  });
  it("does not begin a turn when it came in the middle of one", () => {
    expect(describeHarnessNotice(row(reminder(taskNotification("t1", 'Agent "A" finished', "completed", "x"))))![0]!.starts).toBe(false);
  });
});

describe("what else comes by itself", () => {
  it("shows a helper's report, and its id only in the text as it came", () => {
    const report = describeHarnessNotice(row(AGENT_SHAPE_A))![0]!;
    expect(report).toMatchObject({ kind: "message", name: "Report from a helper", source: AGENT_SHAPE_A });
    expect(report.text).not.toContain(AGENT_ID);
  });
  it("leaves ordinary words alone", () => expect(describeHarnessNotice(row("Agent finished"))).toBeNull());
  it("keeps a line of Lens in its place", () => expect(describeSystemNotice(row(SETUP_STEP))).toEqual([{ kind: "notice", name: SETUP_STEP, own: true }]));
  it("tells a compaction and a command, and marks one that failed", () => {
    expect(describeCompaction(row("", { compaction: { phase: "started", trigger: "auto" } }))![0]).toMatchObject({ kind: "compaction", state: "running", says: "by itself" });
    expect(describeSlashCommand(row("", { slashCommand: { command: "/model", args: "small", phase: "done" } }))![0]).toMatchObject({ kind: "model", name: "Model: small" });
    expect(describeSlashCommand(row("", { slashCommand: { command: "model", args: "small", phase: "failed", detail: "Not known" } }))![0]).toMatchObject({ state: "failed", says: "Not known" });
    expect(describeSlashCommand(row(""))).toBeNull();
  });
  it("leads from a message to where it was said, and leaves a chat between two alone", () => {
    const chat = vi.fn();
    const describeSignal = makeDescribeSignal({ chat, task: vi.fn(), decision: vi.fn(), file: vi.fn() });
    const content = '<nexus from="Reviewer" thread="design">\nLook at the rail.\n</nexus>';
    const [event] = describeSignal(row(content))!;
    expect(event).toMatchObject({ kind: "message", name: "Message from Reviewer", shown: true, own: true });
    event!.goes!.run();
    expect(chat).toHaveBeenCalledWith("thread", "design");
    expect(describeSignal(row(content, { nexus: { mode: "dm" } }))).toBeNull();
  });
});
