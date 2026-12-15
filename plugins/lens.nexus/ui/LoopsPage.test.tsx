// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { KindMark } from "./LoopInspector";
import { LoopsPage } from "./LoopsPage";
import type { LoopCandidate, LoopRow, LoopsBackend } from "./loopsApi";

afterEach(cleanup);

it.each(["reminder", "script", "watcher"] as const)("keeps the %s symbol when switching to All jobs", kind => {
  const { container, rerender } = render(<KindMark project kind={kind} />);
  const shape = container.querySelector("svg")!.innerHTML;
  rerender(<KindMark kind={kind} />);
  expect(container.querySelector("svg")!.innerHTML).toBe(shape);
});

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
  const row = (await screen.findByRole("button", { name: "Inspect Erp pr watch" })).closest("li")!;
  expect(row.closest("section")?.querySelector("h2")?.textContent).toContain("Found on this machine");
  expect(within(row).queryByRole("switch")).toBeNull();
  expect(within(row).getByRole("button", { name: "Adopt Erp pr watch" }).hasAttribute("disabled")).toBe(false);
  fireEvent.click(within(row).getByRole("button", { name: "Open log" }));
  const inspector = await screen.findByRole("complementary", { name: "Inspect Erp pr watch" });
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
  const { invoke, backend } = fixture();
  const onOpenAllJobs = vi.fn();
  render(<LoopsPage backend={backend} projectId="lens" targets={["triage"]} gatewayUrl="http://localhost:7777" onOpenAllJobs={onOpenAllJobs} />);
  await screen.findByText("Branch check");
  expect(invoke).toHaveBeenCalledWith("loops_list", { project: "lens", targets: ["triage"], gatewayUrl: "http://localhost:7777" });
  expect(invoke).not.toHaveBeenCalledWith("loops_list", {});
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
  expect(await screen.findByText(/Background job scheduler is offline/)).toBeTruthy();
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

it("shows project machine jobs as read-only with precise times and the original schedule in details", async () => {
  const candidates = [
    { ...found, schedule: "*-*-* *:*:20" },
    { ...found, id: "daily", name: "Morning check", schedule: "*-*-* 03:00:00" },
    { ...found, id: "raw", name: "Custom check", schedule: "Mon..Fri 12:00" },
  ];
  const invoke = vi.fn(async (verb: string) => verb === "loops_list" ? { loops: [], candidates } : { entries: [] });
  render(<LoopsPage projectId="jobs-calendar" backend={{ invoke } as LoopsBackend} onOpenAllJobs={vi.fn()} />);
  expect(screen.getByRole("heading", { name: "Job library" })).toBeTruthy();
  await screen.findByText("20s past each minute");
  expect(screen.getByText("Daily at 03:00")).toBeTruthy();
  expect(screen.getByText("Mon..Fri 12:00")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Adopt/ })).toBeNull();
  expect(screen.queryByRole("switch")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Inspect Erp pr watch" }));
  expect(within(await screen.findByRole("complementary")).getByText("*-*-* *:*:20")).toBeTruthy();
  expect(invoke.mock.calls.every(([verb]) => ["loops_list", "loops_history"].includes(verb))).toBe(true);
});

it("clears empty project filters without changing the saved fold state or reloading jobs", async () => {
  const { invoke, backend } = fixture();
  render(<LoopsPage projectId="jobs-filter" backend={backend} onOpenAllJobs={vi.fn()} />);
  await screen.findByText("Branch check");
  fireEvent.click(screen.getByRole("button", { name: /^Scripts/ }));
  expect(screen.getByText("No jobs match these filters.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByText("Branch check")).toBeTruthy();
  expect(screen.getByText("Erp pr watch")).toBeTruthy();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("keeps project job icons consistent in details and uses the same agent mark for qualified targets", async () => {
  const candidates = [found, { ...found, id: "other", name: "Other watcher", target: "agent:BEACON" }];
  const invoke = vi.fn(async (verb: string) => verb === "loops_list" ? { loops: [], candidates } : { entries: [] });
  render(<LoopsPage projectId="jobs-icons" backend={{ invoke } as LoopsBackend} onOpenAllJobs={vi.fn()} />);
  const first = (await screen.findByRole("button", { name: "Inspect Erp pr watch" })).closest("tr")!;
  const second = screen.getByRole("button", { name: "Inspect Other watcher" }).closest("tr")!;
  const avatar = (row: HTMLElement) => row.querySelector(".nx-identicon")?.outerHTML;
  expect(avatar(first)).toBeTruthy();
  expect(avatar(second)).toEqual(avatar(first));
  expect(within(second).getByText("BEACON")).toBeTruthy();
  fireEvent.click(within(second).getByRole("button"));
  const details = await screen.findByRole("complementary", { name: "Inspect Other watcher" });
  expect(avatar(details)).toEqual(avatar(first));
  const icon = (el: HTMLElement) => within(el).getByRole("img", { name: "Watcher" }).innerHTML;
  expect(icon(details)).toBeTruthy();
  expect(within(second).getAllByText("Watcher").length).toBeGreaterThan(0);
});

it("combines collection, name, status and exact target filters without another scan", async () => {
  const candidates = [
    { ...found, name: "nexus-board-triage", target: "triage", attention: null, result: "listening" },
    { ...found, id: "job-42", name: "lens-editor-board", target: "agent:triage", attention: null, result: "listening" },
  ];
  const invoke = vi.fn(async () => ({ loops: [{ ...managed, target: "BEACON" }], candidates }));
  render(<LoopsPage projectId="library" backend={{ invoke } as LoopsBackend} onOpenAllJobs={vi.fn()} />);
  const table = await screen.findByRole("table");
  const watchers = screen.getByRole("button", { name: /^Watchers/ });
  fireEvent.click(watchers);
  expect(within(table).getAllByRole("row")).toHaveLength(3);
  expect(within(table).getByText("Nexus board")).toBeTruthy();
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "JOB-42 listening" } });
  expect(within(table).getByText("Editor board")).toBeTruthy();
  expect(within(table).queryByText("Nexus board")).toBeNull();
  const select = screen.getByRole("combobox");
  expect(within(select).getAllByRole("option", { name: "triage" })).toHaveLength(1);
  const option = within(select).getByRole("option", { name: "BEACON" }) as HTMLOptionElement;
  fireEvent.change(select, { target: { value: option.value } });
  expect(screen.getByText("No jobs match these filters.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  fireEvent.click(watchers);
  fireEvent.click(watchers);
  expect(screen.getByText("Branch check")).toBeTruthy();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("sorts last runs by actual time and opens the matching job from a table cell", async () => {
  const candidates = [
    { ...found, id: "later", name: "Later", last_run: "2026-12-15T13:00:00Z" },
    { ...found, id: "earlier", name: "Earlier", last_run: "2026-12-14T16:00:00Z" },
  ];
  const invoke = vi.fn(async (verb: string) => verb === "loops_list" ? { loops: [], candidates } : { entries: [] });
  render(<LoopsPage projectId="library-time" backend={{ invoke } as LoopsBackend} onOpenAllJobs={vi.fn()} />);
  const table = await screen.findByRole("table");
  const sort = within(table).getByRole("button", { name: "Last run" });
  const first = () => within(table).getAllByRole("row")[1];
  fireEvent.click(sort);
  expect(within(first()).getByText("Earlier")).toBeTruthy();
  fireEvent.click(sort);
  expect(within(first()).getByText("Later")).toBeTruthy();
  fireEvent.click(within(first()).getByText("Always on"));
  expect(await screen.findByRole("complementary", { name: "Inspect Later" })).toBeTruthy();
});

it("preserves managed controls in the inspector and keeps machine rows read only", async () => {
  const { backend, invoke } = fixture();
  render(<LoopsPage projectId="library-managed" backend={backend} onOpenAllJobs={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Inspect Branch check" }));
  const inspector = within(await screen.findByRole("complementary"));
  expect(inspector.getByRole("button", { name: "Edit" })).toBeTruthy();
  expect(inspector.getByRole("button", { name: "Run now" })).toBeTruthy();
  expect(inspector.getByRole("switch")).toBeTruthy();
  fireEvent.click(inspector.getByRole("button", { name: "Close inspector" }));
  fireEvent.click(screen.getByRole("button", { name: "Inspect Erp pr watch" }));
  expect(within(await screen.findByRole("complementary")).queryByRole("switch")).toBeNull();
  expect(invoke.mock.calls.every(([verb]) => ["loops_list", "loops_history"].includes(verb))).toBe(true);
});
