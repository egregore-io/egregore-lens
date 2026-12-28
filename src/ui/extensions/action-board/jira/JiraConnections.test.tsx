// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import { JiraConnections } from "./JiraConnections";
import { resetJiraBoardOpenPullCooldownForTests, useJiraPullOnBoardOpen, type JiraBoardDoor } from "./jiraBoard";
import { FAKE_TOKEN, fakeJiraDoor } from "./jiraFakeDoor.testkit";

vi.mock("@/ui/extensions/host", () => ({
  currentActionItemsDoor: () => undefined,
  openSettingsLink: vi.fn(() => true),
}));

const consoleCalls: unknown[][] = [];
beforeEach(() => {
  consoleCalls.length = 0;
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { consoleCalls.push(args); });
  }
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

/** The token must never reach the page, a stored value or the console. */
function expectTokenNowhere() {
  expect(document.body.innerHTML).not.toContain(FAKE_TOKEN);
  for (const input of document.querySelectorAll("input")) expect(input.value).not.toContain(FAKE_TOKEN);
  expect(JSON.stringify(consoleCalls)).not.toContain(FAKE_TOKEN);
  expect(JSON.stringify(localStorage)).not.toContain(FAKE_TOKEN);
}

it("lists connections with health and Used by; Used by opens the project's routing", async () => {
  const { door } = fakeJiraDoor();
  const openRouting = vi.fn();
  render(<JiraConnections door={door} openRouting={openRouting} />);
  expect(await screen.findByText("Connections · 2")).toBeTruthy();
  const healthy = document.querySelector<HTMLElement>('[data-connection="c1"]')!;
  expect(within(healthy).getByText("Connected")).toBeTruthy();
  fireEvent.click(within(healthy).getByRole("button", { name: "Bravo Jira routing" }));
  expect(openRouting).toHaveBeenCalledWith("b");
  const rejected = document.querySelector<HTMLElement>('[data-connection="c2"]')!;
  expect(within(rejected).getByText("Key no longer valid")).toBeTruthy();
  expect(within(rejected).getByText("no projects")).toBeTruthy();
  // token_rejected: the row offers Reconnect, not Configure.
  expect(within(rejected).getByRole("button", { name: /Reconnect ops@example.com/ })).toBeTruthy();
});

it("connects a new account: the token goes to the runtime once and the field is emptied", async () => {
  const { door } = fakeJiraDoor();
  render(<JiraConnections door={door} />);
  fireEvent.click(await screen.findByRole("button", { name: /Add connection/ }));
  fireEvent.change(screen.getByLabelText("Site URL"), { target: { value: "https://team.atlassian.net" } });
  fireEvent.change(screen.getByLabelText("Atlassian email"), { target: { value: "design@example.com" } });
  const token = screen.getByLabelText("API token") as HTMLInputElement;
  expect(token.type).toBe("password");
  fireEvent.change(token, { target: { value: FAKE_TOKEN } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  await screen.findByText("Connection");
  expect(door.jiraConnect).toHaveBeenCalledWith({ siteUrl: "https://team.atlassian.net", email: "design@example.com", token: FAKE_TOKEN });
  expect(token.value).toBe("");
  expect(screen.getByText("design@example.com")).toBeTruthy();
  expectTokenNowhere();
});

it("redacts the token from a refusal and clears the field", async () => {
  const { door } = fakeJiraDoor();
  door.jiraConnect.mockRejectedValueOnce(new Error(`boom: bad credential ${FAKE_TOKEN} sent`));
  render(<JiraConnections door={door} />);
  fireEvent.click(await screen.findByRole("button", { name: /Add connection/ }));
  fireEvent.change(screen.getByLabelText("Site URL"), { target: { value: "https://team.atlassian.net" } });
  fireEvent.change(screen.getByLabelText("Atlassian email"), { target: { value: "x@example.com" } });
  fireEvent.change(screen.getByLabelText("API token"), { target: { value: FAKE_TOKEN } });
  fireEvent.click(screen.getByRole("button", { name: "Connect" }));
  expect((await screen.findByRole("alert")).textContent).toContain("[redacted]");
  expect((screen.getByLabelText("API token") as HTMLInputElement).value).toBe("");
  expectTokenNowhere();
});

it("token_rejected -> Reconnect -> Replace token sends only the connection and the new token", async () => {
  const { door } = fakeJiraDoor();
  render(<JiraConnections door={door} />);
  fireEvent.click(await screen.findByRole("button", { name: /Reconnect ops@example.com/ }));
  expect(screen.getByText("Jira rejected the saved token. Paste a new one to reconnect.")).toBeTruthy();
  const token = screen.getByLabelText("New API token") as HTMLInputElement;
  fireEvent.change(token, { target: { value: FAKE_TOKEN } });
  fireEvent.click(screen.getByRole("button", { name: "Replace token" }));
  await screen.findByText("Connection");
  expect(door.jiraConnect).toHaveBeenCalledWith({ connectionId: "c2", token: FAKE_TOKEN });
  await waitFor(() => expect(screen.getAllByText("Connected").length).toBeGreaterThan(0));
  expect(screen.getByText("Token saved")).toBeTruthy();
  expectTokenNowhere();
});

it("renames a connection without asking for the token", async () => {
  const { door } = fakeJiraDoor();
  render(<JiraConnections door={door} />);
  fireEvent.click(await screen.findByRole("button", { name: /Configure host@example.com/ }));
  fireEvent.click(screen.getByRole("button", { name: "Rename" }));
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "Egregore main" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(door.jiraConnect).toHaveBeenCalledWith({ connectionId: "c1", label: "Egregore main" }));
  expect(door.jiraConnect.mock.calls[0]![0]).not.toHaveProperty("token");
  expect(await screen.findByText(/Egregore main/)).toBeTruthy();
});

it("disconnect shows what it removes, from board.jira_disconnect_impact", async () => {
  const { door } = fakeJiraDoor();
  render(<JiraConnections door={door} />);
  fireEvent.click(await screen.findByRole("button", { name: /Configure host@example.com/ }));
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("Disconnect host@example.com from egregore.atlassian.net?");
  expect(dialog.textContent).toContain("This removes routing for Atlas and Bravo.");
  expect(dialog.textContent).toContain("3 tickets lose their Jira link.");
  expect(door.jiraDisconnectImpact).toHaveBeenCalledWith({ connectionId: "c1" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Disconnect" }));
  await screen.findByText("Connections · 1");
  expect(door.jiraDisconnect).toHaveBeenCalledWith({ connectionId: "c1" });
});

it("Sync now reports the error count from board.jira_sync_now", async () => {
  const { door } = fakeJiraDoor();
  render(<JiraConnections door={door} />);
  fireEvent.click(await screen.findByRole("button", { name: /Configure host@example.com/ }));
  fireEvent.click(screen.getByRole("button", { name: /Sync now/ }));
  expect((await screen.findByText(/Pushed 2/)).textContent).toBe("Pushed 2 · pulled 1 · 1 error");
  expect(door.jiraSyncNow).toHaveBeenCalledWith({ connectionId: "c1" });
});

it("re-reads on Jira board.changed only, with no timed poll", async () => {
  const intervals = vi.spyOn(window, "setInterval");
  const { door, state } = fakeJiraDoor();
  render(<JiraConnections door={door} />);
  await screen.findByText("Connections · 2");
  const reads = door.jiraConnections.mock.calls.length;
  act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { id: "item-1", updated: true } })); });
  expect(door.jiraConnections.mock.calls.length).toBe(reads);
  (state.connections[1] as Record<string, unknown>).tokenRejected = false;
  (state.connections[1] as Record<string, unknown>).authState = "ok";
  act(() => { window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT, { detail: { kind: "jira", jira: true, connectionId: "c2" } })); });
  await waitFor(() => expect(screen.queryByText("Key no longer valid")).toBeNull());
  // The only timer is the 30 s clock for "2 min ago" text; never a 5 s status poll.
  expect(intervals.mock.calls.every(([, ms]) => ms !== 5000)).toBe(true);
});

it("triggers a cooldown-guarded pullOnly Jira sync when the Action Board opens", () => {
  resetJiraBoardOpenPullCooldownForTests();
  const { door } = fakeJiraDoor();
  function Probe({ active, projectId, d }: { active: boolean; projectId?: string | null; d: JiraBoardDoor }) {
    useJiraPullOnBoardOpen(active, projectId, d);
    return null;
  }

  const { rerender, unmount } = render(<Probe active={false} projectId="proj-1" d={door} />);
  expect(door.jiraSyncNow).not.toHaveBeenCalled();

  rerender(<Probe active={true} projectId="proj-1" d={door} />);
  expect(door.jiraSyncNow).toHaveBeenCalledTimes(1);
  expect(door.jiraSyncNow).toHaveBeenCalledWith({ pullOnly: true, projectId: "proj-1" });

  // Rapid re-open within cooldown does not hammer Jira.
  rerender(<Probe active={false} projectId="proj-1" d={door} />);
  rerender(<Probe active={true} projectId="proj-1" d={door} />);
  expect(door.jiraSyncNow).toHaveBeenCalledTimes(1);

  // Opening a different scope (global board) triggers one pullOnly call for that scope.
  rerender(<Probe active={true} projectId={null} d={door} />);
  expect(door.jiraSyncNow).toHaveBeenCalledTimes(2);
  expect(door.jiraSyncNow).toHaveBeenLastCalledWith({ pullOnly: true });
  unmount();
});
