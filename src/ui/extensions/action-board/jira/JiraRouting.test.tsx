// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { JiraRouting } from "./JiraRouting";
import { fakeJiraDoor } from "./jiraFakeDoor.testkit";

vi.mock("@/ui/extensions/host", () => ({
  currentActionItemsDoor: () => undefined,
  openSettingsLink: vi.fn(() => true),
}));
vi.mock("../actionBoardModel", () => ({
  statusLabel: (status: string) => ({
    backlog: "Backlog", todo: "Todo", in_progress: "In Progress", in_review: "In Review",
    blocked: "Blocked", done: "Done", cancelled: "Cancelled",
  } as Record<string, string>)[status] ?? status,
}));
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const select = (name: string) => screen.getByRole("combobox", { name }) as HTMLSelectElement;

it("routes a project: pick a connection, then a Jira project, then save", async () => {
  const { door } = fakeJiraDoor();
  render(<JiraRouting projectId="c" door={door} />);
  await screen.findByText("Destination");
  expect(screen.getByText("Select a site and account to see its Jira projects.")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Jira project" })).toBeNull();
  fireEvent.change(select("Connection"), { target: { value: "c1" } });
  await waitFor(() => expect(select("Jira project").options.length).toBe(4));
  expect(door.jiraListProjects).toHaveBeenCalledWith({ connectionId: "c1" });
  const save = screen.getByRole("button", { name: "Save routing" }) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.change(select("Jira project"), { target: { value: "SUP" } });
  expect(screen.queryByText(/also routed from/)).toBeNull();
  fireEvent.click(save);
  await waitFor(() => expect(door.jiraLinkProject).toHaveBeenCalledWith({
    projectId: "c", connectionId: "c1", jiraProjectKey: "SUP", jiraProjectName: "Support desk",
  }));
  // Saved: the status mapping appears, and Remove routing is offered.
  expect(await screen.findByText("Status mapping")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove routing" })).toBeTruthy();
});

it("warns before and after saving a Jira project another project already uses", async () => {
  const { door } = fakeJiraDoor();
  render(<JiraRouting projectId="c" door={door} />);
  await screen.findByText("Destination");
  fireEvent.change(select("Connection"), { target: { value: "c1" } });
  await waitFor(() => expect(select("Jira project").options.length).toBe(4));
  fireEvent.change(select("Jira project"), { target: { value: "DEMO" } });
  expect(screen.getByText(/DEMO is also routed from Atlas\. Tickets from both projects land in the same Jira project\./)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save routing" }));
  await screen.findByText("Status mapping");
  expect(screen.getByText(/DEMO is also routed from Atlas/)).toBeTruthy();
});

it("a rejected token blocks routing and offers Reconnect", async () => {
  const { door } = fakeJiraDoor();
  const manage = vi.fn();
  render(<JiraRouting projectId="c" door={door} manageConnections={manage} />);
  await screen.findByText("Destination");
  fireEvent.change(select("Connection"), { target: { value: "c2" } });
  expect(screen.getByText("Key no longer valid. Replace it in Action Board before routing tickets.")).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Jira project" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  expect(manage).toHaveBeenCalledWith("c2");
});

it("maps stages to Jira statuses; Auto clears; the mapping saves for real", async () => {
  const { door, state } = fakeJiraDoor();
  Object.assign(state.links[0]!, { statusMapping: { todo: "1", done: "5" } });
  render(<JiraRouting projectId="a" door={door} />);
  await screen.findByText("Status mapping");
  await waitFor(() => expect(select("Jira status for Todo").disabled).toBe(false));
  expect(door.jiraListStatuses).toHaveBeenCalledWith({ projectId: "a" });
  expect(select("Jira status for Todo").value).toBe("1");
  fireEvent.change(select("Jira status for In Review"), { target: { value: "4" } });
  fireEvent.change(select("Jira status for Done"), { target: { value: "" } });
  expect(select("Jira status for Done").selectedOptions[0]!.textContent).toBe("Auto");
  fireEvent.click(screen.getByRole("button", { name: "Save mapping" }));
  await screen.findByText("Status mapping saved.");
  expect(door.jiraSetStatusMapping).toHaveBeenCalledWith({ projectId: "a", statusMapping: { in_review: "4", todo: "1" } });
});

it("shows statusMappingErrors as needs remapping", async () => {
  const { door, state } = fakeJiraDoor();
  Object.assign(state.links[0]!, {
    statusMapping: { todo: "1", in_progress: "99" },
    statusMappingErrors: [{ lensStatus: "in_progress", jiraStatusId: "99" }],
  });
  render(<JiraRouting projectId="a" door={door} />);
  await screen.findByText("Status mapping");
  await waitFor(() => expect(select("Jira status for In Progress").disabled).toBe(false));
  const row = document.querySelector<HTMLElement>('[data-stage="in_progress"]')!;
  expect(within(row).getByText("Needs remapping")).toBeTruthy();
  expect(select("Jira status for In Progress").selectedOptions[0]!.textContent).toBe("Missing status (99)");
  expect(document.querySelector('[data-stage="todo"] .lens-jira-badge')).toBeNull();
});

it("refuses a mapping the backend rejects and keeps the draft", async () => {
  const { door } = fakeJiraDoor();
  door.jiraSetStatusMapping.mockResolvedValueOnce({ ok: false, error: "Unknown Jira status id(s) for DEMO: 4" } as never);
  render(<JiraRouting projectId="a" door={door} />);
  await screen.findByText("Status mapping");
  await waitFor(() => expect(select("Jira status for Todo").disabled).toBe(false));
  fireEvent.change(select("Jira status for Todo"), { target: { value: "4" } });
  fireEvent.click(screen.getByRole("button", { name: "Save mapping" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Unknown Jira status id(s) for DEMO: 4");
  expect(select("Jira status for Todo").value).toBe("4");
});

it("removes a routing after confirming", async () => {
  const { door } = fakeJiraDoor();
  render(<JiraRouting projectId="a" door={door} />);
  fireEvent.click(await screen.findByRole("button", { name: "Remove routing" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("Sync stops for Atlas.");
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove routing" }));
  await waitFor(() => expect(door.jiraLinkProject).toHaveBeenCalledWith({ projectId: "a", connectionId: null, jiraProjectKey: null }));
  await waitFor(() => expect(screen.queryByText("Status mapping")).toBeNull());
});

it("toggles inbound Jira import and lets the operator pick one receiver on a shared Jira project", async () => {
  const { door, state } = fakeJiraDoor();
  // Link project c to DEMO as well so DEMO is shared between Atlas (a) and Charlie (c).
  Object.assign(state.links[2]!, { connectionId: "c1", jiraProjectKey: "DEMO", jiraProjectName: "Demo project" });
  render(<JiraRouting projectId="a" door={door} />);
  const toggle = (await screen.findByLabelText(/Import new tickets from Jira/)) as HTMLInputElement;
  expect(toggle.checked).toBe(false);
  fireEvent.click(toggle);
  await waitFor(() => expect(door.jiraSetInbound).toHaveBeenCalledWith({ projectId: "a", inboundEnabled: true }));

  const receiver = select("Receive new DEMO tickets");
  expect(receiver.value).toBe("");
  fireEvent.change(receiver, { target: { value: "c" } });
  await waitFor(() => expect(door.jiraSetInbound).toHaveBeenCalledWith({ projectId: "c", inboundReceiver: true }));
});
