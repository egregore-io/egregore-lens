// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LoopsPage } from "./LoopsPage";
import type { LoopCandidate, LoopRow, LoopsBackend } from "./loopsApi";

afterEach(cleanup);

const managed: LoopRow = {
  name: "Branch check", id: "branch-check", kind: "reminder", command: "Check stale branches",
  target: "triage", delivery: "quiet", schedule: "hourly", enabled: true, made_by: "operator",
  project: "lens", scheduler: "systemd", unit: "lens-nexus-loop-branch-check.timer", origin: "managed",
  result: "failed", last_run: null, next_run: null, attention: "Last run failed", changed_at: null,
};
const found: LoopCandidate = {
  id: "systemd:erp-pr-watch.service", name: "erp-pr-watch", unit: "erp-pr-watch.service", kind: "watcher",
  target: "BEACON", schedule: null, origin: "systemd", enabled: true, result: "failed", attention: "Last run failed", last_run: null, next_run: null,
};

function fixture() {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "loops_list") return { loops: [managed], candidates: [found], scheduler: "in-process" };
    if (verb === "loops_history") return { entries: [{ at: "2026-11-26T14:00:00Z", result: "Started", message: "Service started" }] };
    return { id: args?.loopId ?? "new-record" };
  });
  return { invoke, backend: { invoke } as LoopsBackend };
}

it("inspects machine jobs without offering a mutation and reads their journal by discovered identity", async () => {
  const { invoke, backend } = fixture();
  render(<LoopsPage backend={backend} />);
  const row = (await screen.findByRole("button", { name: "Inspect erp-pr-watch" })).closest("li")!;
  expect(row.closest("section")?.querySelector("h2")?.textContent).toContain("Found on this machine");
  expect(within(row).queryByRole("switch")).toBeNull();
  expect(within(row).getByRole("button", { name: /Adopt.*later/ }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(within(row).getByRole("button", { name: "Open log" }));
  const inspector = await screen.findByRole("complementary", { name: "Inspect erp-pr-watch" });
  expect(await within(inspector).findByText("Service started")).toBeTruthy();
  expect(within(inspector).queryByText("Run now")).toBeNull();
  expect(invoke).toHaveBeenCalledWith("loops_history", { loopId: found.id });
  expect(invoke.mock.calls.every(([verb]) => ["loops_list", "loops_history"].includes(verb))).toBe(true);
});

it("scopes project reads and creates a real project reminder with the selected delivery", async () => {
  const { invoke, backend } = fixture();
  render(<LoopsPage backend={backend} projectId="lens" targets={["triage"]} gatewayUrl="http://localhost:7777" />);
  await screen.findByText("Branch check");
  expect(invoke).toHaveBeenCalledWith("loops_list", { project: "lens", targets: ["triage"], gatewayUrl: "http://localhost:7777" });
  fireEvent.click(screen.getByRole("button", { name: "New job" }));
  const dialog = screen.getByRole("dialog", { name: "New job" });
  const form = within(dialog);
  expect(form.getByText("Runs while Nexus is running")).toBeTruthy();
  fireEvent.change(form.getByLabelText("Name"), { target: { value: "Review updates" } });
  fireEvent.change(form.getByLabelText("Message"), { target: { value: "Review updates for Lens." } });
  fireEvent.click(form.getByRole("radio", { name: /Wake/ }));
  fireEvent.change(form.getByLabelText("Target agent"), { target: { value: "triage" } });
  fireEvent.click(form.getByRole("button", { name: "Create job" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(invoke).toHaveBeenCalledWith("loops_save", { draft: {
    name: "Review updates", kind: "reminder", command: "Review updates for Lens.", schedule: "hourly",
    delivery: "wake", target: "triage", project: "lens",
  } });
});

it("in a project's Nexus tab, puts the All jobs door beside New job", async () => {
  const { backend } = fixture();
  const onOpenAllJobs = vi.fn();
  render(<LoopsPage backend={backend} projectId="lens" targets={["triage"]} gatewayUrl="http://localhost:7777" onOpenAllJobs={onOpenAllJobs} />);
  await screen.findByText("Branch check");
  fireEvent.click(screen.getByRole("button", { name: "All jobs" }));
  expect(onOpenAllJobs).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "New job" })).toBeTruthy();
});

it("routes managed controls by ID and confirms deletion", async () => {
  const { invoke, backend } = fixture();
  render(<LoopsPage backend={backend} />);
  fireEvent.click(await screen.findByRole("switch", { name: "Enable Branch check" }));
  expect(invoke).toHaveBeenCalledWith("loops_set_enabled", { loopId: managed.id, enabled: false });
  fireEvent.click(screen.getByRole("button", { name: "Inspect Branch check" }));
  const inspector = await screen.findByRole("complementary", { name: "Inspect Branch check" });
  await waitFor(() => expect(within(inspector).getByRole("button", { name: "Run now" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(within(inspector).getByRole("button", { name: "Run now" }));
  expect(invoke).toHaveBeenCalledWith("loops_run", { loopId: managed.id });
  await screen.findByText("Run requested for Branch check.");
  fireEvent.click(within(inspector).getByRole("button", { name: "Delete Branch check" }));
  const dialog = screen.getByRole("dialog");
  expect(invoke.mock.calls.some(([verb]) => verb === "loops_delete")).toBe(false);
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete job" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("loops_delete", { loopId: managed.id }));
});

it("keeps offline fallback schedules editable and suppresses execution while its companion is offline", async () => {
  const row = { ...managed, scheduler: "in-process", unit: null };
  const invoke = vi.fn(async (verb: string) => verb === "loops_list"
    ? { loops: [row], candidates: [], scheduler: "in-process", companion_ready: false } : verb === "loops_history" ? { entries: [] } : { id: row.id });
  render(<LoopsPage backend={{ invoke } as LoopsBackend} />);
  expect(await screen.findByText(/Nexus jobs companion is offline/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Inspect Branch check" }));
  const inspector = screen.getByRole("complementary", { name: "Inspect Branch check" });
  expect(within(inspector).getByRole("button", { name: "Run now" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(within(inspector).getByRole("button", { name: "Edit" }));
  const form = within(screen.getByRole("dialog", { name: "Edit job" }));
  fireEvent.change(form.getByLabelText("Name"), { target: { value: "Review stale branches" } });
  fireEvent.click(form.getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("loops_save", {
    loopId: row.id, draft: {
      name: "Review stale branches", command: row.command, delivery: row.delivery, kind: row.kind, schedule: row.schedule,
      target: row.target, project: row.project,
    },
  }));
});

it("reports a failed discovery and retries without presenting the failure as an empty list", async () => {
  const invoke = vi.fn().mockRejectedValueOnce(new Error("unavailable"))
    .mockResolvedValue({ loops: [], candidates: [], scheduler: "systemd", companion_ready: false });
  render(<LoopsPage backend={{ invoke }} />);
  const error = await screen.findByRole("alert");
  expect(screen.queryByText("No jobs found on this machine.")).toBeNull();
  fireEvent.click(within(error).getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No jobs found on this machine.")).toBeTruthy();
});
