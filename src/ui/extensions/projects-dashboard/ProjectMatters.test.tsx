// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentHealthAlert, WaitingAgentRequest } from "@/ports/attention";
import type { PersistedActionItem } from "@/ui/extensions/host";
import { ProjectMatters } from "./ProjectMatters";
import { ProjectsHomeNeedsProvider } from "./ProjectsHomeNeeds";
import type { ProjectsHomeNeed } from "./ProjectsHomeNeedsModel";

const calls = vi.hoisted(() => ({ change: vi.fn(), open: vi.fn(() => true) }));
const port = vi.hoisted(() => ({
  listTaskSummaries: vi.fn(async (): Promise<unknown[]> => []),
  listDecisionSummaries: vi.fn(async (): Promise<unknown[]> => []),
  subscribe: () => () => {},
}));
vi.mock("@/ports/comments/runtimeCommentsPort", () => ({ useRuntimeCommentsPort: () => port }));
vi.mock("./DecisionDiscussSlot", () => ({
  useDecisionCardSender: () => null,
  useTicketNoteSender: () => ({ recipientLabel: null, agent: null, send: vi.fn() }),
}));
vi.mock("./ProjectsHomeNeedsModel", async original => ({
  ...(await original<typeof import("./ProjectsHomeNeedsModel")>()),
  changeNeedTicket: calls.change,
}));
vi.mock("@/ui/extensions/host", async original => ({
  ...(await original<object>()),
  CommentThreads: ({ label }: { label: string }) => <label>{label}<textarea /></label>,
  useProjectCommentDelivery: () => null,
  openReferenceOverlay: calls.open,
  useOpenTaskTabOptional: () => null,
  useOpenTaskTabReplacing: () => null,
}));

const NOW = 1_000_000_000, HOUR = 3_600_000;
const intent = { projectId: "p", itemId: "x", visit: 0 } as never;
const project = { id: "p", name: "Harbor", icon: null, color: null };
const review = { save: vi.fn() };
const ticket = (more = {}) => ({
  id: "t1", ref: "T-1", title: "Panes", description: "Look at them.", status: "oversight_ready", egregoreProjectId: "p",
  assignee: { type: "user", id: "you" }, metadata: {}, updatedAt: 1, ...more,
}) as unknown as PersistedActionItem;
const answer = vi.fn(async () => ({ ok: true }));
let n = 0;
// A receipt outlives its test for a moment, so no two tests use the same key.
let run = 0;
const need = (body: object, more = {}) => {
  n += 1;
  return { key: `p/${run}/${n}`, intent, project, since: NOW - n * HOUR, title: `Matter ${n}`, ref: null, askedBy: "a_scout", why: "Scout asked: which one?", body, ...more } as unknown as ProjectsHomeNeed;
};
const decision = (options: object[]) => need({
  kind: "decision", source: { answer, reopen: null },
  decision: { id: "d1", ref: "D-1", projectId: "p", title: "Which", context: "Read this first.", options, recommendation: "", askedBy: {}, createdAt: 1, revision: 1 },
}, { title: "Which one?", ref: "D-1" });

const side = vi.fn();
function show(rows: ProjectsHomeNeed[], more: Partial<Parameters<typeof ProjectMatters>[0]> = {}) {
  return render(<ProjectsHomeNeedsProvider rows={rows} onOpenItem={side}>
    <ProjectMatters rows={rows} requests={[]} side={side} nameOf={id => ({ a_scout: "Scout" })[id] ?? id} now={NOW} {...more} />
  </ProjectsHomeNeedsProvider>);
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
beforeEach(() => { n = 0; run += 1; });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const card = (name: string) => within(screen.getByRole("article", { name }));

it("says who asks, where, what, why and what each answer means, and opens it at the side", async () => {
  show([decision([{ key: "a", label: "Open ones", description: "Only those", recommended: true }, { key: "b", label: "All", description: "" }])]);
  const which = card("Which one?");
  expect(which.getByText("Scout")).toBeTruthy();
  expect(which.getByText(/ · D\u20111 · Harbor$/)).toBeTruthy();
  expect(which.getByText("Read this first.")).toBeTruthy();
  const pick = which.getByRole("button", { name: /Open ones/ });
  expect(pick.textContent).toContain("Only those");
  expect(pick.textContent).toContain("Scout’s pick");
  expect(which.getByRole("button", { name: "All" }).textContent).toBe("All");
  press("Open Which one? at the side");
  expect(side).toHaveBeenCalledWith(`p/${run}/1`);
  fireEvent.click(which.getByRole("button", { name: "All" }));
  await waitFor(() => expect(answer).toHaveBeenCalledWith(expect.objectContaining({ id: "d1" }), { kind: "option", key: "b" }));
});

it("opens the longest waiting one, has the others as lines, and closes none when another is opened", () => {
  show([need({ kind: "ticket", ticket: ticket(), review }), decision([])], { inProject: true });
  expect(screen.getAllByRole("heading", { level: 3 }).map(title => title.textContent)).toEqual(["Which one?", "Matter 1"]);
  const lines = () => ["Which one?", "Matter 1"].map(name => screen.getByRole("button", { name }).getAttribute("aria-expanded"));
  expect(lines()).toEqual(["true", "false"]);
  expect(screen.queryByText("Look at them.")).toBeNull();
  expect(screen.queryByText(/Harbor/)).toBeNull();
  press("Matter 1");
  expect(lines()).toEqual(["true", "true"]);
  expect(screen.getByText("Look at them.")).toBeTruthy();
  press("Accept");
  expect(calls.change).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: "t1" }), { kind: "accept" });
});

it("sends a ticket back with a reason and moves an install window", () => {
  show([need({ kind: "ticket", ticket: ticket(), review })]);
  press("Send back");
  fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), { target: { value: "One pane is missing" } });
  press("Submit reason");
  expect(calls.change).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { kind: "return", reason: "One pane is missing" });
  cleanup();
  show([need({ kind: "install", ticket: ticket({ status: "todo", scheduledStart: "2030-01-01T09:00" }), review })]);
  press("Go");
  expect(calls.change).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { kind: "approve-install" });
  press("Later");
  fireEvent.change(screen.getByLabelText("Next install window"), { target: { value: "2040-01-01T10:00" } });
  press("Save window");
  expect(calls.change).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { kind: "later", time: "2040-01-01T10:00" });
});

it("answers a question where it was asked, in the ticket's own thread", async () => {
  port.listTaskSummaries.mockResolvedValue([{ taskId: "t1", count: 2, state: "open",
    latest: { id: "e", preview: "Which one shall it be?", author: { kind: "agent", id: "a_scout", label: "Scout" }, createdAt: 1 } }]);
  show([need({ kind: "discussion", threadId: "th_1", ticket: ticket() })]);
  expect(screen.getByText("Scout asked: which one?")).toBeTruthy();
  expect(await screen.findByText("Which one shall it be?")).toBeTruthy();
  const button = screen.getByRole("button", { name: "Thread, 2 comments: Matter 1" });
  fireEvent.click(button);
  const thread = screen.getByRole("region", { name: "Thread: Matter 1" });
  expect(document.activeElement).toBe(within(thread).getByRole("textbox"));
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(screen.queryByRole("region", { name: "Thread: Matter 1" })).toBeNull();
  expect(document.activeElement).toBe(button);
  press("Open");
  expect(calls.open).toHaveBeenCalledWith(expect.objectContaining({ alias: "T-1", threadRef: "th_1" }));
  expect(document.body.textContent).not.toContain("th_1");
});

it("archives or keeps a quiet project, without a thread nobody could read", () => {
  const prompt = { quietDays: 7, archive: vi.fn(async () => undefined), keep: vi.fn(async () => undefined) };
  show([need({ kind: "archive", prompt }, { askedBy: null })]);
  expect(screen.queryByRole("button", { name: /Discuss|Ask|Open chat/ })).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  press("Archive");
  expect(prompt.archive).toHaveBeenCalled();
});

it("puts agents that wait first, each request answered in place, and those without input in one matter", () => {
  const openLane = vi.fn(), openMiller = vi.fn();
  const request = (key: string, kind: string, title: string, openedAtMs: number) => ({
    key, kind, title, projectId: "p", project: { name: "Harbor" }, openedAtMs, openLane, agent: { name: "Weaver", harnessLabel: "Claude" },
    control: { key, id: key, purpose: "permission", audience: "user", allowedActions: ["accept", "decline"], metadata: {}, respond: vi.fn(async () => {}) },
    quickActions: { allow: "accept", deny: "decline" },
  }) as unknown as WaitingAgentRequest;
  const alert = (name: string, open: () => void) => ({ key: name, kind: "setup", title: "", agent: { name, harnessLabel: "" }, sinceMs: NOW - HOUR, open }) as AgentHealthAlert;
  show([need({ kind: "ticket", ticket: ticket(), review })], {
    requests: [request("two", "edit", "Edit a file", NOW - 60_000), request("one", "command", "Run the checks", NOW - 120_000)],
    alerts: [alert("Miller", openMiller), alert("Porter", vi.fn())],
  });
  expect(screen.getAllByRole("heading", { level: 3 }).map(title => title.textContent))
    .toEqual(["Run the checks", "Edit a file", "Matter 1", "Two agents do not take messages"]);
  expect(screen.getByText(/ · Harbor · wants to run a command$/)).toBeTruthy();
  expect(card("Run the checks").getByRole("button", { name: /Allow/ })).toBeTruthy();
  expect(card("Edit a file").queryByRole("button", { name: /Allow/ })).toBeNull();
  press("Edit a file");
  expect(card("Edit a file").getByRole("button", { name: /Allow/ })).toBeTruthy();
  fireEvent.click(card("Run the checks").getByRole("button", { name: "Open chat with Weaver" }));
  expect(openLane).toHaveBeenCalled();
  press("Two agents do not take messages");
  press("Open the chat with Miller: needs setup or a sign-in");
  expect(openMiller).toHaveBeenCalled();
});

it("reads on after the first dozen", () => {
  show(Array.from({ length: 14 }, () => need({ kind: "ticket", ticket: ticket(), review })));
  expect(screen.getAllByRole("article")).toHaveLength(12);
  press("Show 2 more");
  expect(screen.getAllByRole("article")).toHaveLength(14);
});
