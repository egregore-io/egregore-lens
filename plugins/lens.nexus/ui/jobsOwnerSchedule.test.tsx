// @vitest-environment jsdom
// adopt for a chosen owner, custom schedule time zone and days.
import { ThemeScope } from "@lens/plugin";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LoopsPage } from "./LoopsPage";
import { zoneOption } from "./JobParts";
import { resetLoopsCacheForTest, type LoopCandidate, type LoopsBackend } from "./loopsApi";

afterEach(() => {
  cleanup();
  resetLoopsCacheForTest();
});

const found: LoopCandidate = {
  id: "systemd:archive-reports.timer", name: "archive-reports", origin: "systemd", kind: "script", target: null,
  unit: "archive-reports.timer", schedule: "*-*-* 17:00:00", enabled: true, last_run: null, next_run: null,
  result: null, attention: null, owner_kind: "system", owner_id: "system",
};
const owners = [{ agentId: "a_drafter1", name: "Drafter" }, { agentId: "a_scout1", name: "Scout" }];

function backend(handler: (verb: string, args?: Record<string, unknown>) => unknown) {
  const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
    if (verb === "loops_list") return { loops: [], candidates: [found], scheduler: "systemd", companion_ready: true };
    if (verb === "loops_history") return { entries: [] };
    return handler(verb, args);
  });
  return { invoke, backend: { invoke } as LoopsBackend };
}

describe("adopt owner", () => {
  it("sends the chosen agent's id and shows the backend's refusal inline", async () => {
    const { invoke, backend: b } = backend(() => {
      throw new Error("Owner is not a known agent");
    });
    render(<LoopsPage backend={b} owners={owners} />);
    fireEvent.click(await screen.findByRole("button", { name: "Adopt Archive reports" }));
    const review = within(screen.getByRole("region", { name: "Adopt into Nexus" }));
    const owner = review.getByLabelText("Owner") as HTMLSelectElement;
    expect([...owner.options].map((o) => o.textContent)).toEqual(["System", "Drafter", "Scout"]);
    fireEvent.change(owner, { target: { value: "a_scout1" } });
    fireEvent.click(review.getByRole("button", { name: "Adopt job" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith("loops_adopt", { loopId: found.id, ownerId: "a_scout1" }),
    );
    expect((await review.findByRole("alert")).textContent).toBe("Owner is not a known agent");
  });
});

describe("custom schedule", () => {
  it("saves several days in a chosen time zone, and shows day and zone errors inline", async () => {
    let refuse = true;
    const { invoke, backend: b } = backend((verb) => {
      if (verb === "loops_save" && refuse) {
        refuse = false;
        throw new Error("Unknown time zone");
      }
      return { id: "new-id" };
    });
    render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage backend={b} projectId="lens" projectName="Lens" onOpenAllJobs={vi.fn()} /></ThemeScope>);
    fireEvent.click(await screen.findByRole("button", { name: "New job" }));
    let form = within(screen.getByRole("form", { name: "New job" }));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Review" } });
    fireEvent.change(form.getByLabelText("Message"), { target: { value: "Review the queue." } });
    fireEvent.change(form.getByLabelText("When"), { target: { value: "pick" } });

    const schedule = within(screen.getByRole("region", { name: "Custom schedule" }));
    fireEvent.change(schedule.getByLabelText("Repeat"), { target: { value: "Weekly" } });
    for (const day of ["Mon", "Tue", "Wed", "Thu", "Fri"])
      if ((schedule.getByLabelText(day) as HTMLInputElement).checked) fireEvent.click(schedule.getByLabelText(day));
    expect(schedule.getByRole("alert").textContent).toBe("Choose at least one day");
    expect(schedule.getByRole("button", { name: "Use schedule" }).hasAttribute("disabled")).toBe(true);
    for (const day of ["Mon", "Wed"]) fireEvent.click(schedule.getByLabelText(day));
    const otherZone =
      Intl.DateTimeFormat().resolvedOptions().timeZone === "UTC" ? "Asia/Tokyo" : "UTC";
    fireEvent.change(schedule.getByLabelText("Time zone"), { target: { value: otherZone } });
    expect(schedule.getByText(`Mon, Wed at 09:00 · ${zoneOption(otherZone)}`)).toBeTruthy();
    fireEvent.click(schedule.getByRole("button", { name: "Use schedule" }));

    form = within(screen.getByRole("form", { name: "New job" }));
    fireEvent.click(form.getByRole("button", { name: "Create job" }));
    const draft = expect.objectContaining({ schedule: "Mon, Wed at 09:00", timeZone: otherZone, weekdays: ["mon", "wed"] });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("loops_save", { draft }));
    expect((await form.findByRole("alert")).textContent).toBe("Unknown time zone");
  });
});

describe("preset clears the saved zone and days", () => {
  // A store that keeps any omitted field, as the pre-backend did, so only the
  // editor's explicit clears can drop a saved zone or day set.
  function store() {
    const rows = new Map<string, Record<string, unknown>>();
    const invoke = vi.fn(async (verb: string, args?: Record<string, unknown>) => {
      if (verb === "loops_list") return { loops: [...rows.values()], candidates: [], scheduler: "systemd", companion_ready: true };
      if (verb === "loops_history") return { entries: [] };
      if (verb === "loops_save") {
        const id = (args?.loopId as string | undefined) ?? "j1";
        rows.set(id, {
          id, origin: "managed", scheduler: "systemd", made_by: "operator", unit: null, enabled: true, last_run: null,
          next_run: null, result: null, attention: null, changed_at: null, ...rows.get(id), ...(args?.draft as object),
        });
        return { id };
      }
      return {};
    });
    return { rows, invoke, backend: { invoke } as LoopsBackend };
  }
  const reopen = async (name: string) => {
    // After a save the job's inspect page may still be open; otherwise open it from the list.
    await waitFor(() => expect(screen.queryByRole("region", { name: `Inspect ${name}` }) ?? screen.queryByRole("button", { name: `Inspect ${name}` })).toBeTruthy());
    if (!screen.queryByRole("region", { name: `Inspect ${name}` })) fireEvent.click(screen.getByRole("button", { name: `Inspect ${name}` }));
    fireEvent.click(within(await screen.findByRole("region", { name: `Inspect ${name}` })).getByRole("button", { name: "Edit" }));
    return within(screen.getByRole("form", { name: "Edit job" }));
  };
  const pickDays = () => {
    const schedule = within(screen.getByRole("region", { name: "Custom schedule" }));
    return ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].filter(d => (schedule.getByLabelText(d) as HTMLInputElement).checked);
  };
  async function saveMonWedManila(s: ReturnType<typeof store>) {
    render(<ThemeScope value={{ "data-pc-layout": "compact" }}><LoopsPage backend={s.backend} projectId="lens" projectName="Lens" onOpenAllJobs={vi.fn()} /></ThemeScope>);
    fireEvent.click(await screen.findByRole("button", { name: "New job" }));
    const form = within(screen.getByRole("form", { name: "New job" }));
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Standup" } });
    fireEvent.change(form.getByLabelText("Message"), { target: { value: "Stand up." } });
    fireEvent.change(form.getByLabelText("When"), { target: { value: "pick" } });
    const schedule = within(screen.getByRole("region", { name: "Custom schedule" }));
    fireEvent.change(schedule.getByLabelText("Repeat"), { target: { value: "Weekly" } });
    for (const day of ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]) {
      const box = schedule.getByLabelText(day) as HTMLInputElement;
      if (box.checked !== (day === "Mon" || day === "Wed")) fireEvent.click(box);
    }
    fireEvent.change(schedule.getByLabelText("Time zone"), { target: { value: "Asia/Manila" } });
    fireEvent.click(schedule.getByRole("button", { name: "Use schedule" }));
    fireEvent.click(within(screen.getByRole("form", { name: "New job" })).getByRole("button", { name: "Create job" }));
    await waitFor(() => expect(s.rows.get("j1")).toMatchObject({ schedule: "Mon, Wed at 09:00", timeZone: "Asia/Manila", weekdays: ["mon", "wed"] }));
  }

  it("save Mon/Wed Manila, reopen, switch to daily, save, reopen: no days and no zone", async () => {
    const s = store();
    await saveMonWedManila(s);
    let form = await reopen("Standup");
    fireEvent.change(form.getByLabelText("When"), { target: { value: "pick" } });
    expect(pickDays()).toEqual(["Mon", "Wed"]);
    expect((screen.getByLabelText("Time zone") as HTMLSelectElement).value).toBe("Asia/Manila");
    fireEvent.click(screen.getByRole("button", { name: "Edit job" }));
    form = within(screen.getByRole("form", { name: "Edit job" }));
    fireEvent.change(form.getByLabelText("When"), { target: { value: "daily" } });
    fireEvent.click(form.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(s.invoke).toHaveBeenCalledWith("loops_save", {
      loopId: "j1", draft: expect.objectContaining({ schedule: "daily", timeZone: null, weekdays: null }),
    }));
    await waitFor(() => expect(s.rows.get("j1")).toMatchObject({ schedule: "daily", timeZone: null, weekdays: null }));

    form = await reopen("Standup");
    fireEvent.change(form.getByLabelText("When"), { target: { value: "pick" } });
    const schedule = within(screen.getByRole("region", { name: "Custom schedule" }));
    expect((schedule.getByLabelText("Repeat") as HTMLSelectElement).value).not.toBe("Weekly");
    expect(schedule.queryByRole("group", { name: "Days" })).toBeNull();
  });

  it("daily inside Custom keeps the chosen zone and clears the days", async () => {
    const s = store();
    await saveMonWedManila(s);
    const form = await reopen("Standup");
    fireEvent.change(form.getByLabelText("When"), { target: { value: "pick" } });
    const schedule = within(screen.getByRole("region", { name: "Custom schedule" }));
    fireEvent.change(schedule.getByLabelText("Repeat"), { target: { value: "Daily" } });
    fireEvent.click(schedule.getByRole("button", { name: "Use schedule" }));
    fireEvent.click(within(screen.getByRole("form", { name: "Edit job" })).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(s.rows.get("j1")).toMatchObject({ schedule: "Daily at 09:00", timeZone: "Asia/Manila", weekdays: null }));
  });

  it("an unrelated edit keeps the saved zone and days", async () => {
    const s = store();
    await saveMonWedManila(s);
    s.invoke.mockClear();
    const form = await reopen("Standup");
    fireEvent.change(form.getByLabelText("Name"), { target: { value: "Standup moved" } });
    fireEvent.click(form.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(s.invoke).toHaveBeenCalledWith("loops_save", expect.anything()));
    const sent = s.invoke.mock.calls.find(([verb]) => verb === "loops_save")![1] as { draft: Record<string, unknown> };
    expect(sent.draft).not.toHaveProperty("timeZone");
    expect(sent.draft).not.toHaveProperty("weekdays");
    expect(sent.draft.schedule).toBe("Mon, Wed at 09:00");
    await waitFor(() => expect(s.rows.get("j1")).toMatchObject({ name: "Standup moved", timeZone: "Asia/Manila", weekdays: ["mon", "wed"] }));
    const again = await reopen("Standup moved");
    fireEvent.change(again.getByLabelText("When"), { target: { value: "pick" } });
    expect(pickDays()).toEqual(["Mon", "Wed"]);
    expect((screen.getByLabelText("Time zone") as HTMLSelectElement).value).toBe("Asia/Manila");
  });
});
