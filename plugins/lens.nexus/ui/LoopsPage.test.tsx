// @vitest-environment jsdom
import { ThemeScope } from "@lens/plugin";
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
  target: "coordinator", delivery: "quiet", schedule: "hourly", enabled: true, made_by: "operator",
  project: "lens", scheduler: "systemd", unit: "lens-nexus-loop-branch-check.timer", origin: "managed",
  result: "failed", last_run: null, next_run: null, attention: "Last run failed", changed_at: null,
};
const found: LoopCandidate = {
  id: "systemd:erp-pr-watch.service", name: "erp-pr-watch", unit: "erp-pr-watch.service", kind: "watcher",
  target: "HELPER", schedule: null, origin: "systemd", enabled: true, result: "failed", attention: "Last run failed", last_run: null, next_run: null,
};

function fixture() {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "loops_list") return { loops: [managed], candidates: [found], scheduler: "in-process" };
    if (verb === "loops_history") return { entries: [{ at: "2026-11-26T14:00:00Z", result: "Started", message: "Service started" }] };
    return { id: args?.loopId ?? "new-record" };
  });
  return { invoke, backend: { invoke } as LoopsBackend };
}

const page = (name: string) => screen.findByRole("region", { name: `Inspect ${name}` });

it("inspects machine jobs without offering a mutation and reads their journal by discovered identity", async () => {
  const { invoke, backend } = fixture();
  render(<LoopsPage backend={backend} />);
  const row = (await screen.findByRole("button", { name: "Inspect ERP PR watch" })).closest(".nx-list-row") as HTMLElement;
  expect(row.closest("section")?.querySelector("h2")?.textContent).toContain("Found on this machine");
  expect(within(row).getByText("Always on · Read only · Last run failed")).toBeTruthy();
  expect(within(row).getByRole("button", { name: "Adopt ERP PR watch" }).hasAttribute("disabled")).toBe(false);
  fireEvent.click(within(row).getByRole("button", { name: "Inspect ERP PR watch" }));
  const job = await page("ERP PR watch");
  expect(await within(job).findByText("Service started")).toBeTruthy();
  expect(within(job).queryByText("Run now")).toBeNull();
  expect(within(job).queryByRole("button", { name: "Pause" })).toBeNull();
  expect(within(job).getByText("Machine jobs are read only.")).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith("loops_history", { loopId: found.id });
  // The machine-wide page also reads script identities; nothing else.
  expect(invoke.mock.calls.every(([verb]) => ["loops_list", "loops_history", "system_identities_list"].includes(verb))).toBe(true);
});

it("scopes project reads and creates a real project reminder with the selected delivery", async () => {
  const { invoke, backend } = fixture();
  render(<LoopsPage backend={backend} projectId="lens" targets={["coordinator"]} gatewayUrl="http://localhost:7777" />);
  await screen.findByText("Branch check");
  expect(invoke).toHaveBeenCalledWith("loops_list", { project: "lens", targets: ["coordinator"], gatewayUrl: "http://localhost:7777" });
  fireEvent.click(screen.getByRole("button", { name: "New job" }));
  const form = within(screen.getByRole("form", { name: "New job" }));
  expect(form.getByText("Nexus")).toBeTruthy();
  fireEvent.change(form.getByLabelText("Name"), { target: { value: "Review updates" } });
  fireEvent.change(form.getByLabelText("Message"), { target: { value: "Review updates for Lens." } });
  fireEvent.change(form.getByLabelText("Delivery"), { target: { value: "wake" } });
  fireEvent.change(form.getByLabelText("Target agent"), { target: { value: "coordinator" } });
  expect(form.getByText("Reminder · Every hour · coordinator")).toBeTruthy();
  fireEvent.click(form.getByRole("button", { name: "Create job" }));
  await waitFor(() => expect(screen.queryByRole("form", { name: "New job" })).toBeNull());
  expect(invoke).toHaveBeenCalledWith("loops_save", { draft: {
    name: "Review updates", kind: "reminder", command: "Review updates for Lens.", schedule: "hourly",
    delivery: "wake", target: "coordinator", project: "lens",
  } });
});

it("in a project's Nexus tab, pairs the All jobs tab with the project's own tab", async () => {
  const { invoke, backend } = fixture();
  const onOpenAllJobs = vi.fn();
  render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage backend={backend} projectId="lens" projectName="Lens" targets={["coordinator"]} gatewayUrl="http://localhost:7777" onOpenAllJobs={onOpenAllJobs} /></ThemeScope>);
  await screen.findByText("Branch check");
  expect(invoke).toHaveBeenCalledWith("loops_list", { project: "lens", targets: ["coordinator"], gatewayUrl: "http://localhost:7777" });
  expect(invoke).not.toHaveBeenCalledWith("loops_list", {});
  const tabs = within(screen.getByRole("navigation", { name: "Job scope" }));
  expect(tabs.getByRole("button", { name: "Lens" }).getAttribute("aria-current")).toBe("page");
  fireEvent.click(tabs.getByRole("button", { name: "All jobs" }));
  expect(onOpenAllJobs).toHaveBeenCalledOnce();
  expect(screen.getByRole("heading", { name: "Job library" })).toBeTruthy();
  expect(screen.getByText("Lens · Scheduled work")).toBeTruthy();
  expect(screen.getByRole("button", { name: "New job" })).toBeTruthy();
});

it("routes managed controls by ID and confirms deletion", async () => {
  const { invoke, backend } = fixture();
  render(<LoopsPage backend={backend} />);
  fireEvent.click(await screen.findByRole("button", { name: "Inspect Branch check" }));
  const job = await page("Branch check");
  // Scripts design: the row switch pauses, the inspector beside the list runs and deletes.
  fireEvent.click(screen.getByRole("switch", { name: "Enable Branch check" }));
  expect(invoke).toHaveBeenCalledWith("loops_set_enabled", { loopId: managed.id, enabled: false });
  await waitFor(() => expect(within(job).getByRole("button", { name: "Run now" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(within(job).getByRole("button", { name: "Run now" }));
  expect(invoke).toHaveBeenCalledWith("loops_run", { loopId: managed.id });
  await screen.findByText("Run requested for Branch check.");
  fireEvent.click(within(job).getByRole("button", { name: "Delete Branch check" }));
  // Delete confirms over the list: the job's name, its consequence, Keep or Delete.
  const dialog = screen.getByRole("dialog", { name: "Delete this job?" });
  expect(dialog.textContent).toContain("Branch check");
  expect(dialog.textContent).toContain("This cannot be undone.");
  expect(within(dialog).getByRole("button", { name: "Keep job" })).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Delete job" }).getAttribute("data-lens-variant")).toBe("destructive");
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
  const job = await page("Branch check");
  expect(within(job).getByRole("button", { name: "Run now" }).hasAttribute("disabled")).toBe(true);
  fireEvent.click(within(job).getByRole("button", { name: "Edit" }));
  const form = within(screen.getByRole("form", { name: "Edit job" }));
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
  expect(screen.queryByText("No jobs yet.")).toBeNull();
  fireEvent.click(within(error).getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("No jobs yet.")).toBeTruthy();
});

it("shows project machine jobs as read-only with precise times and the original schedule in details", async () => {
  const candidates = [
    { ...found, schedule: "*-*-* *:*:20" },
    { ...found, id: "daily", name: "Morning check", schedule: "*-*-* 03:00:00" },
    { ...found, id: "raw", name: "Custom check", schedule: "Mon..Fri 12:00" },
  ];
  const invoke = vi.fn(async (verb: string) => verb === "loops_list" ? { loops: [], candidates } : { entries: [] });
  render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage projectId="jobs-calendar" backend={{ invoke } as LoopsBackend} onOpenAllJobs={vi.fn()} /></ThemeScope>);
  expect(screen.getByRole("heading", { name: "Job library" })).toBeTruthy();
  await screen.findByText("Every minute");
  expect(screen.getByText("Daily at 03:00")).toBeTruthy();
  expect(screen.getByText("Mon..Fri 12:00")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Adopt/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Inspect ERP PR watch" }));
  const job = await page("ERP PR watch");
  expect(within(job).getByText("*-*-* *:*:20")).toBeTruthy();
  expect(within(job).queryByRole("button", { name: "Pause" })).toBeNull();
  expect(invoke.mock.calls.every(([verb]) => ["loops_list", "loops_history"].includes(verb))).toBe(true);
});

it("clears empty project filters without reloading jobs", async () => {
  const { invoke, backend } = fixture();
  render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage projectId="jobs-filter" backend={backend} onOpenAllJobs={vi.fn()} /></ThemeScope>);
  await screen.findByText("Branch check");
  fireEvent.click(screen.getByRole("button", { name: /^Scripts/ }));
  expect(screen.getByText("No jobs match.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(screen.getByText("Branch check")).toBeTruthy();
  expect(screen.getByText("ERP PR watch")).toBeTruthy();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("uses the same agent mark for qualified targets in the list and on the job page", async () => {
  const candidates = [found, { ...found, id: "other", name: "Other watcher", target: "agent:HELPER" }];
  const invoke = vi.fn(async (verb: string) => verb === "loops_list" ? { loops: [], candidates } : { entries: [] });
  render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage projectId="jobs-icons" backend={{ invoke } as LoopsBackend} onOpenAllJobs={vi.fn()} /></ThemeScope>);
  const first = (await screen.findByRole("button", { name: "Inspect ERP PR watch" }));
  const second = screen.getByRole("button", { name: "Inspect Other watcher" });
  const avatar = (row: HTMLElement) => row.querySelector(".nx-identicon")?.outerHTML;
  expect(avatar(first)).toBeTruthy();
  expect(avatar(second)).toEqual(avatar(first));
  expect(within(second).getByText("HELPER")).toBeTruthy();
  expect(within(second).getByText("Watcher")).toBeTruthy();
  fireEvent.click(second);
  const job = await page("Other watcher");
  expect(avatar(job)).toEqual(avatar(first));
  expect(within(job).getByText("This machine · Watcher")).toBeTruthy();
});

it("combines collection, name, status and exact target filters without another scan", async () => {
  const candidates = [
    { ...found, name: "nexus-board-coordinator", target: "coordinator", attention: null, result: "listening" },
    { ...found, id: "job-42", name: "lens-editor-board", target: "agent:coordinator", attention: null, result: "listening" },
  ];
  const invoke = vi.fn(async () => ({ loops: [{ ...managed, target: "HELPER" }], candidates }));
  render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage projectId="library" backend={{ invoke } as LoopsBackend} onOpenAllJobs={vi.fn()} /></ThemeScope>);
  const list = await screen.findByRole("list", { name: "Project jobs" });
  const watchers = screen.getByRole("button", { name: /^Watchers/ });
  fireEvent.click(watchers);
  expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  expect(within(list).getByText("Nexus board")).toBeTruthy();
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "JOB-42 listening" } });
  expect(within(list).getByText("Editor board")).toBeTruthy();
  expect(within(list).queryByText("Nexus board")).toBeNull();
  const select = screen.getByRole("combobox", { name: "Target agent" });
  expect(within(select).getAllByRole("option", { name: "coordinator" })).toHaveLength(1);
  const option = within(select).getByRole("option", { name: "HELPER" }) as HTMLOptionElement;
  fireEvent.change(select, { target: { value: option.value } });
  expect(screen.getByText("No jobs match.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
  fireEvent.click(watchers);
  fireEvent.click(watchers);
  expect(screen.getByText("Branch check")).toBeTruthy();
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("opens the matching job from any part of its row", async () => {
  const candidates = [
    { ...found, id: "later", name: "Later", last_run: "2026-12-15T13:00:00Z" },
    { ...found, id: "earlier", name: "Earlier", last_run: "2026-12-14T16:00:00Z" },
  ];
  const invoke = vi.fn(async (verb: string) => verb === "loops_list" ? { loops: [], candidates } : { entries: [] });
  render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage projectId="library-time" backend={{ invoke } as LoopsBackend} onOpenAllJobs={vi.fn()} /></ThemeScope>);
  const list = await screen.findByRole("list", { name: "Project jobs" });
  expect(within(list).getAllByRole("listitem").map(item => item.querySelector("b")?.textContent)).toEqual(["Later", "Earlier"]);
  fireEvent.click(within(within(list).getAllByRole("listitem")[0]!).getByText("Always on"));
  expect(await page("Later")).toBeTruthy();
});

it("keeps managed controls on the job page, returns to the list, and keeps machine jobs read only", async () => {
  const { backend, invoke } = fixture();
  render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage projectId="library-managed" backend={backend} onOpenAllJobs={vi.fn()} /></ThemeScope>);
  fireEvent.click(await screen.findByRole("button", { name: "Inspect Branch check" }));
  const job = within(await page("Branch check"));
  expect(job.getByRole("button", { name: "Edit" })).toBeTruthy();
  expect(job.getByRole("button", { name: "Run now" })).toBeTruthy();
  expect(job.getByRole("button", { name: "Pause" })).toBeTruthy();
  fireEvent.click(job.getByRole("button", { name: "Jobs" }));
  fireEvent.click(await screen.findByRole("button", { name: "Inspect ERP PR watch" }));
  expect(within(await page("ERP PR watch")).queryByRole("button", { name: "Pause" })).toBeNull();
  expect(invoke.mock.calls.every(([verb]) => ["loops_list", "loops_history"].includes(verb))).toBe(true);
});

it("counts the listed jobs by type and combines the strip with search without refreshing", async () => {
  const { invoke, backend } = fixture();
  render(<LoopsPage backend={backend} />);
  const strip = within(await screen.findByRole("group", { name: "Filter by kind" }));
  const reminders = strip.getByRole("button", { name: "Reminders 1" });
  // Machine jobs count too (scripts design): the found erp-pr-watch is a watcher.
  expect(strip.getByRole("button", { name: "Watchers 1" })).toBeTruthy();
  expect(strip.getByRole("button", { name: "Scripts 0" })).toBeTruthy();
  fireEvent.click(reminders);
  expect(reminders.getAttribute("aria-pressed")).toBe("true");
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "ERP helper" } });
  expect(screen.getByText("No jobs match.")).toBeTruthy();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "branch" } });
  fireEvent.click(reminders);
  expect(within(screen.getByRole("list", { name: "Scheduled jobs" })).getByText("Branch check")).toBeTruthy();
  // One jobs scan and one script identities read; filtering refreshes neither.
  expect(invoke.mock.calls.map(([verb]) => verb).sort()).toEqual(["loops_list", "system_identities_list"]);
});

it("uses live project rows for the Deco inspector, including pause and details", async () => {
  const { backend, invoke } = fixture();
  render(<ThemeScope value={{ "data-pc-design": "deco" }}>
    <LoopsPage backend={backend} projectId="lens" projectName="Lens" onOpenAllJobs={vi.fn()} />
  </ThemeScope>);
  const aside = await screen.findByRole("complementary", { name: "Selected job" });
  expect(within(aside).getByRole("heading", { name: "Branch check" })).toBeTruthy();
  fireEvent.click(within(aside).getByRole("button", { name: "Pause" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("loops_set_enabled", { loopId: managed.id, enabled: false }));
  fireEvent.click(within(aside).getByRole("button", { name: "Details" }));
  expect(await page("Branch check")).toBeTruthy();
});

it.each(["compact", "cards"])("preserves the %s project job layout under Deco", async layout => {
  const { backend } = fixture();
  const { container } = render(<ThemeScope value={{ "data-pc-design": "deco", "data-pc-layout": layout }}>
    <LoopsPage backend={backend} projectId="lens" projectName="Lens" onOpenAllJobs={vi.fn()} />
  </ThemeScope>);
  await screen.findByText("Branch check");
  expect(container.querySelector(".nxjf")).toBeNull();
});
