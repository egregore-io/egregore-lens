// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NeedsYouItem } from "@/runtime/types/projects";
import { setRegisteredExtensionDisabled } from "@/stores/extensions/extensionHost";
import type { DecisionNoteSender } from "./projectDecisions";
import { asksBack, NeedsYouCard, waitsSince } from "./NeedsYouCard";
import { buildRequestNeeds, useNeedReceipts, type ProjectsHomeNeed } from "./ProjectsHomeNeedsModel";
import type { NeedsYouQueue } from "./useNeedsYouQueue";

const mocks = vi.hoisted(() => ({
  sender: null as unknown, openSurface: vi.fn((..._: unknown[]) => true), deliver: vi.fn(), roster: [] as unknown[], report: vi.fn(),
}));
vi.mock("./DecisionDiscussSlot", () => ({
  useDecisionCardSender: () => mocks.sender, useTicketNoteSender: () => mocks.sender,
}));
vi.mock("@/plugin/registerManifestPlugins", async original => ({
  ...(await original<object>()), requestPluginSurfaceOpen: (...args: unknown[]) => mocks.openSurface(...args),
}));
vi.mock("@/ui/extensions/host", async original => ({
  ...(await original<object>()),
  CommentThreads: () => null,
  useProjectCommentDelivery: () => ({ targets: [], rosterTargets: mocks.roster, send: mocks.deliver }),
  surfaceUserActionError: mocks.report,
}));

const HOUR = 3_600_000, NOW = new Date(2026, 5, 10, 18, 0).getTime();
const project = { id: "p", name: "Harbor", icon: null, color: null };
const answer = vi.fn(), reopen = vi.fn(), send = vi.fn();
const sender = (more: Partial<DecisionNoteSender> = {}) => ({
  recipientLabel: "sender", outcomeRecipientLabel: "sender", outcomeRecipientKey: "key", outcomeUnreachableReason: null,
  agent: { name: "sender", agentId: "a_sender", gatewayUrl: "http://gateway" }, send, ...more,
}) as DecisionNoteSender;
const OPTIONS = [
  { key: "a", label: "Tonight", description: "After hours", recommended: true },
  { key: "b", label: "Tomorrow", description: "Together with the rest", recommended: false },
];
function decision(more: object = {}, since = NOW - 5 * HOUR) {
  return {
    key: "p/decision:d", intent: { projectId: "p", itemId: "d", visit: 0 }, project, since, title: "When shall it go in?", ref: "D-1",
    askedBy: "sender", askerId: "a_sender", why: "",
    body: { kind: "decision", source: { answer, reopen, undoScope: reopen }, decision: {
      id: "d", ref: "D-1", projectId: "p", title: "When shall it go in?", context: "The window closes at midnight.", options: OPTIONS,
      recommendation: "", askedBy: { type: "agent", id: "a_sender", label: "sender" }, createdAt: since, revision: 1, ...more,
    } },
  } as unknown as ProjectsHomeNeed;
}
function Card({ row, ...more }: { row: ProjectsHomeNeed } & Partial<Parameters<typeof NeedsYouCard>[0]>) {
  const receipt = useNeedReceipts().find(entry => entry.row.key === row.key);
  return <NeedsYouCard row={row} now={NOW} receipt={receipt} {...more} />;
}
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const field = () => screen.getByRole("textbox") as HTMLInputElement;
const write = async (words: string) => {
  fireEvent.change(field(), { target: { value: words } });
  await act(async () => { fireEvent.submit(field()); });
};

beforeEach(() => {
  mocks.sender = sender();
  mocks.roster = [];
  answer.mockImplementation(async (_: unknown, __: unknown, after?: () => Promise<void>) => { await after?.(); return { ok: true, revision: 2 }; });
  reopen.mockResolvedValue({ ok: true });
  send.mockResolvedValue({ ok: true, threadRef: "", sentTo: ["sender"] });
  mocks.deliver.mockResolvedValue({ status: "accepted", providerId: "x", messageId: "m" });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});
/** Lets the moment pass in which a receipt can be taken back. */
const pass = () => act(() => vi.advanceTimersByTimeAsync(5001));

it("records an answer at one press, tells the one who asked, and takes both back", async () => {
  vi.useFakeTimers();
  render(<Card row={decision()} />);
  expect(button(/^Tonight/).textContent).toContain("sender’s pick");
  await act(async () => { fireEvent.click(button(/^Tomorrow/)); });
  expect(answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "d" }), { kind: "option", key: "b" }, expect.any(Function));
  expect(send).toHaveBeenCalledWith("", { recipientKey: "key", purpose: "outcome", revision: 2 });
  expect(screen.getByRole("status").textContent).toBe("Your answer: Tomorrow. Sent to sender.");
  expect(document.activeElement).toBe(button("Undo"));
  await act(async () => { fireEvent.click(button("Undo")); });
  expect(reopen).toHaveBeenCalledWith({ id: "d", ref: "D-1", revision: 2 });
  expect(send).toHaveBeenLastCalledWith("I took my answer back. This is open again.");
  expect(button(/^Tonight/)).toBeTruthy();
  await pass();
});

it("is brief in a small place: the pick first, two answers at most, and a key for all the rest", async () => {
  vi.useFakeTimers();
  const more = vi.fn(), options = [OPTIONS[1], { key: "c", label: "Never", description: "", recommended: false }, OPTIONS[0]];
  render(<Card row={decision({ options })} brief={{ more }} />);
  expect(within(screen.getByRole("group", { name: "Answers" })).getAllByRole("button").map(node => node.textContent)).toEqual(["Tonight", "Tomorrow"]);
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(button("All 3"));
  fireEvent.click(button(/^Discuss/));
  expect(more).toHaveBeenCalledTimes(2);
  await act(async () => { fireEvent.click(button("Tomorrow")); });
  expect(answer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "d" }), { kind: "option", key: "b" }, expect.any(Function));
  expect(button("Undo")).toBeTruthy();
  await pass();
});

it("offers no Undo where the store cannot take an answer back", async () => {
  vi.useFakeTimers();
  const row = decision();
  Object.assign((row.body as { source: object }).source, { reopen: null });
  render(<Card row={row} />);
  await act(async () => { fireEvent.click(button(/^Tonight/)); });
  expect(screen.getByRole("status").textContent).toContain("Your answer: Tonight");
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  await pass();
  expect(button(/^Tonight/)).toBeTruthy();
});

it("takes own words as the answer, and a question back to the one who asked", async () => {
  vi.useFakeTimers();
  render(<Card row={decision()} />);
  await write("Is anybody working then?");
  expect(send).toHaveBeenCalledExactlyOnceWith("Is anybody working then?");
  expect(answer).not.toHaveBeenCalled();
  expect(screen.getByText(/^Sent to sender\./)).toBeTruthy();
  expect(field().value).toBe("");
  expect(button(/^Tonight/)).toBeTruthy();
  await write("On Friday, after lunch");
  expect(answer).toHaveBeenCalledWith(expect.anything(), { kind: "text", text: "On Friday, after lunch" }, expect.any(Function));
  await pass();
  expect(["Why?", "why now? ", "“Really?”"].every(asksBack)).toBe(true);
  expect(["Yes.", "? is not in the name", "On Friday"].some(asksBack)).toBe(false);
});

it("says that no reason was given and asks for it", async () => {
  render(<Card row={decision({ context: "", options: [] })} />);
  expect(screen.getByText("No reason was given.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Is this still needed?" })).toBeNull();
  await act(async () => { fireEvent.click(button("Ask sender what this is about")); });
  expect(send).toHaveBeenCalledWith(expect.stringMatching(/^What is this about.*When shall it go in\?/));
  expect(screen.getByText(/^Sent to sender\./)).toBeTruthy();
});

it("asks whether it is still needed once it has waited a while", async () => {
  const { rerender } = render(<Card row={decision()} />);
  await act(async () => { fireEvent.click(button("Is this still needed?")); });
  expect(send).toHaveBeenCalledWith(expect.stringMatching(/^Is this still needed\? "When shall it go in\?"/));
  rerender(<Card row={decision({}, NOW - HOUR / 2)} />);
  expect(screen.queryByRole("button", { name: "Is this still needed?" })).toBeNull();
});

it("keeps the words and the question when nothing could be stored or sent", async () => {
  render(<Card row={decision()} />);
  answer.mockResolvedValue({ ok: false, message: "It changed in the meantime." });
  await write("On Friday");
  expect(screen.getByRole("alert").textContent).toBe("Not recorded: It changed in the meantime.");
  expect(field().value).toBe("On Friday");
  expect(button(/^Tonight/)).toBeTruthy();
  send.mockResolvedValue({ ok: false, saved: false, message: "The agent is not reachable." });
  await write("Who asks?");
  expect(screen.getByRole("alert").textContent).toBe("Not sent: The agent is not reachable.");
  expect(field().value).toBe("Who asks?");
  send.mockRejectedValue(new Error("The line is cut."));
  await write("Who asks?");
  expect(screen.getByRole("alert").textContent).toBe("Not sent: The line is cut.");
  expect(field().value).toBe("Who asks?");
});

it("keeps a recorded answer in sight until the agent was told or it was closed", async () => {
  vi.useFakeTimers();
  render(<Card row={decision()} />);
  send.mockResolvedValue({ ok: false, saved: false, message: "No line to the agent." });
  await act(async () => { fireEvent.click(button(/^Tonight/)); });
  await pass();
  expect(screen.getByRole("alert").textContent).toContain("The agent was not told: No line to the agent.");
  send.mockResolvedValue({ ok: true, threadRef: "" });
  await act(async () => { fireEvent.click(button("Try again")); });
  expect(screen.getByRole("status").textContent).toBe("Your answer: Tonight. Sent to sender.");
  await pass();
  mocks.sender = sender({ outcomeRecipientLabel: null, outcomeUnreachableReason: "The agent is gone." });
  cleanup();
  render(<Card row={decision()} />);
  await act(async () => { fireEvent.click(button(/^Tonight/)); });
  await pass();
  expect(screen.getByRole("alert").textContent).toContain("The agent is gone.");
  fireEvent.click(button("Close"));
  expect(button(/^Tonight/)).toBeTruthy();
});

it("opens the chat of the one who asked, and shows no id", () => {
  mocks.sender = sender({ agent: { name: "sender", agentId: "a_sender", gatewayUrl: "http://gateway" } });
  render(<Card row={{ ...decision(), askedBy: "a_sender" }} />);
  fireEvent.click(button("Open chat with sender"));
  expect(mocks.openSurface).toHaveBeenCalledWith("lens.nexus", "nexus-conversation",
    { mode: "dm", target: "sender", agentId: "a_sender", gatewayUrl: "http://gateway" }, "sender");
  cleanup();
  mocks.sender = sender({ agent: null });
  render(<Card row={{ ...decision(), askedBy: "a_sender" }} />);
  expect(document.body.textContent).toContain("An agent");
  expect(document.body.innerHTML).not.toContain("a_sender");
});

it("folds to a line that says who, what and why, and works by keyboard", () => {
  const toggle = vi.fn();
  const { rerender } = render(<Card row={decision()} open={false} toggle={toggle} />);
  const line = button("When shall it go in?");
  expect(line.getAttribute("aria-expanded")).toBe("false");
  expect(screen.getByText("sender")).toBeTruthy();
  expect(screen.getByText("The window closes at midnight.")).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
  fireEvent.click(line);
  expect(toggle).toHaveBeenCalledTimes(1);
  rerender(<Card row={decision()} open toggle={toggle} />);
  fireEvent.change(field(), { target: { value: "Half a thought" } });
  button(/^Tonight/).focus();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(toggle).toHaveBeenCalledTimes(2);
  expect(document.activeElement).toBe(line);
  rerender(<Card row={decision()} open={false} toggle={toggle} />);
  rerender(<Card row={decision()} open toggle={toggle} />);
  expect(field().value).toBe("Half a thought");
});

it("says since when in plain words", () => {
  const at = (...time: [number, number, number, number]) => new Date(2026, ...time).getTime();
  expect(waitsSince(at(5, 10, 17, 30), NOW)).toMatch(/^at /);
  expect(waitsSince(at(5, 10, 9, 5), NOW)).toMatch(/^open since /);
  expect(waitsSince(at(5, 9, 22, 0), NOW)).toBe("open since yesterday");
  expect(waitsSince(at(5, 8, 9, 0), NOW)).toBe("open for 2 days");
});

const ADDRESS = "https://sign-in.example/start?key=secret";
function request(more: Partial<NeedsYouItem>, resolve = vi.fn(async () => ({ cleared: true, item: null, verification: null, agent_notified: true, agent_notify_error: null }))) {
  const item = {
    id: "ask", ref: "ask", type: "action", status: "open", project_id: "p", project_name: "Harbor", agent_id: "a_sender", agent_name: "sender",
    reason: "Run the update", detail: "It stops the crash.", link: "", dedupe_key: "ask", version_key: "", created_at: NOW - 5 * HOUR, updated_at: NOW,
    revision: 1, request_count: 1, resolved_at: null, resolved_by: null, resolution_reason: "", decision: null, conversation: null, action: null, metadata: {}, ...more,
  } as NeedsYouItem;
  const queue = { state: "ready", items: [item], counts: {}, error: null, refetch: vi.fn(), resolve } as unknown as NeedsYouQueue;
  return { row: buildRequestNeeds(queue, [project])[0]!, resolve };
}
const command = { action_kind: "command", command: "sh update.sh", cwd: "/work", sign_in_url: null, gateway_url: "http://gateway", link: "" } as const;
const reachable = [{
  linkId: "l", label: "sender", state: "online", unlinked: true, recipient: { projectId: null, kind: "agent", source: "http://gateway", targetId: "a_sender" },
  direct: { providerId: "x", gatewayUrl: "http://gateway", agentId: "a_sender", node: null },
}];

it("checks a command before it is done, says why it is not, and lets one insist", async () => {
  vi.useFakeTimers();
  const resolve = vi.fn(async ({ force }: { force?: boolean }) => force
    ? { cleared: true, item: null, verification: null, agent_notified: false, agent_notify_error: "No line." }
    : { cleared: false, item: null, verification: { status: "failed", detail: "The old version still runs." }, agent_notified: false, agent_notify_error: null });
  render(<Card row={request({ action: command as never }, resolve as never).row} />);
  expect(screen.getByText("sh update.sh")).toBeTruthy();
  expect(button("Copy command")).toBeTruthy();
  await act(async () => { fireEvent.click(button("Done")); });
  expect(screen.getByRole("alert").textContent).toBe("Not done yet: The old version still runs.");
  await act(async () => { fireEvent.click(button("Mark done anyway")); });
  expect(resolve).toHaveBeenLastCalledWith({ id: "ask", resolution_reason: "done", force: true });
  expect(screen.getAllByRole("alert").some(node => node.textContent?.includes("The agent was not told: No line."))).toBe(true);
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  fireEvent.click(button("Close"));
});

it("sends own words to the agent and takes the request off the list, a question leaves it", async () => {
  vi.useFakeTimers();
  mocks.roster = reachable;
  const { row, resolve } = request({ action: command as never });
  render(<Card row={row} />);
  await write("What does it change?");
  expect(mocks.deliver).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ text: 'In reply to "Run the update" (ask)\n\nWhat does it change?' }));
  expect(resolve).not.toHaveBeenCalled();
  await write("Not this week");
  expect(resolve).toHaveBeenCalledWith({ id: "ask", resolution_reason: "answered in own words", dismiss: true });
  await pass();
  mocks.roster = [];
  cleanup();
  render(<Card row={row} />);
  await write("Not this week");
  expect(screen.getByRole("alert").textContent).toContain("Not sent: The agent isn't on the connected Gateway.");
  expect(field().value).toBe("Not this week");
});

it("opens a sign-in without writing out where it leads, and nothing keeps the address", async () => {
  vi.useFakeTimers();
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  const { row, resolve } = request({ reason: "Sign in to the registry", action: { ...command, action_kind: "sign_in", command: null, cwd: null, sign_in_url: ADDRESS } as never });
  render(<Card row={row} />);
  expect(document.body.innerHTML).not.toContain("sign-in.example");
  await act(async () => { fireEvent.click(button(/Open sign-in/)); await vi.advanceTimersByTimeAsync(1000); });
  expect(opened).toHaveBeenCalledWith(ADDRESS, "_blank", "noopener,noreferrer");
  expect(document.body.innerHTML).not.toContain("sign-in.example");
  await act(async () => { fireEvent.click(button(/Done/)); await vi.advanceTimersByTimeAsync(1000); });
  expect(resolve).toHaveBeenCalledWith({ id: "ask", resolution_reason: "signed in" });
  expect(JSON.stringify({ ...localStorage })).not.toContain("sign-in.example");
});

const onThisComputer = (agentId = "a_sender") => ({ ...reachable[0], direct: { ...reachable[0].direct, agentId, gatewayUrl: "http://127.0.0.1:4100" } });

it("names a file letter for letter", () => {
  render(<Card row={request({ link: "/tmp/100% complete.md", action: command as never }).row} />);
  expect(document.body.textContent).toContain("100% complete.md");
});

it("lets a question that is no decision of the board be answered in words, asked by name on this computer", async () => {
  vi.useFakeTimers();
  mocks.roster = [onThisComputer()];
  const { row, resolve } = request({
    type: "decision", decision: null, action: null, agent_id: "sender", reason: "Which harbour first?", detail: "Both are ready.",
    link: "https://harbour.example/plan",
  });
  render(<Card row={row} />);
  expect(document.body.textContent).toContain("Which harbour first?");
  expect(document.body.textContent).toContain("Both are ready.");
  expect(screen.getByText("harbour.example/plan")).toBeTruthy();
  // "Done" would leave the one who asked without an answer.
  expect(screen.queryByRole("button", { name: "Done" })).toBeNull();
  await write("The north one");
  expect(mocks.deliver).toHaveBeenCalledWith(expect.objectContaining({ direct: expect.objectContaining({ agentId: "a_sender" }) }), expect.objectContaining({ text: 'In reply to "Which harbour first?" (ask)\n\nThe north one' }));
  expect(resolve).toHaveBeenCalledWith({ id: "ask", resolution_reason: "answered in own words" });
  await pass();
});

it("keeps an uncertain answer without reporting a refusal and closes only on acceptance", async () => {
  vi.useFakeTimers();
  mocks.roster = [onThisComputer()];
  const { row, resolve } = request({ type: "decision", agent_id: "sender", reason: "Which harbour first?" });
  render(<Card row={row} />);
  mocks.deliver.mockResolvedValueOnce({ status: "refused", reason: "Offline" });
  await write("The north one");
  expect(screen.getByRole("alert").textContent).toContain("Not sent");
  mocks.deliver.mockResolvedValueOnce({ status: "unknown", reason: "No receipt" });
  await write("The north one");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(field().value).toBe("The north one");
  expect(resolve).not.toHaveBeenCalled();
  let accept!: () => void;
  mocks.deliver.mockImplementationOnce(() => new Promise(done => {
    accept = () => done({ status: "accepted", messageId: "m_answer", providerId: "x" });
  }));
  await write("The north one");
  expect(mocks.deliver.mock.calls[2]![1].key).toBe(mocks.deliver.mock.calls[1]![1].key);
  expect(screen.getByText("Sending…")).toBeTruthy();
  expect(resolve).not.toHaveBeenCalled();
  await act(async () => accept());
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("status").textContent).toContain("Sent to sender");
  await pass();
});

it("lets a question on this computer be answered over bridge://local", async () => {
  vi.useFakeTimers();
  mocks.roster = [{ ...reachable[0], direct: { ...reachable[0].direct, agentId: "a_sender", gatewayUrl: "bridge://local" } }];
  const { row, resolve } = request({
    type: "decision", decision: null, action: null, agent_id: "sender", reason: "Which harbour first?",
  });
  render(<Card row={row} />);
  await write("The north one");
  expect(mocks.deliver).toHaveBeenCalledWith(
    expect.objectContaining({ direct: expect.objectContaining({ agentId: "a_sender", gatewayUrl: "bridge://local" }) }),
    expect.objectContaining({ text: 'In reply to "Which harbour first?" (ask)\n\nThe north one' }),
  );
  expect(resolve).toHaveBeenCalledWith({ id: "ask", resolution_reason: "answered in own words" });
  await pass();
});

it.each([
  ["two agents of one name", () => [onThisComputer(), { ...onThisComputer("a_other"), linkId: "l2" }]],
  ["a person of that name", () => [{ ...onThisComputer(), memberKind: "human" }]],
  ["an agent on another computer", () => [{ ...reachable[0], direct: { ...reachable[0].direct, gatewayUrl: "https://remote.example" } }]],
  ["a non-local bridge authority", () => [{ ...reachable[0], direct: { ...reachable[0].direct, gatewayUrl: "bridge://other" } }]],
  ["a bridge authority with extra path", () => [{ ...reachable[0], direct: { ...reachable[0].direct, gatewayUrl: "bridge://local/extra" } }]],
  ["an address that only looks like this computer", () => [{ ...reachable[0], direct: { ...reachable[0].direct, gatewayUrl: "https://127.0.0.1.remote.example" } }]],
] as const)("without a Gateway sends nothing to %s", async (_who, roster) => {
  vi.useFakeTimers();
  mocks.roster = roster();
  render(<Card row={request({ type: "decision", decision: null, action: null, agent_id: "sender" }).row} />);
  await write("The north one");
  expect(mocks.deliver).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("Not sent: The agent isn't reachable on this computer.");
});

it("keeps a question open after a message in the chat, says when it was, and takes one press to settle it", async () => {
  vi.useFakeTimers();
  const wrote = { type: "decision", action: null, reason: "Which harbour first?", metadata: { personWroteAt: NOW - HOUR } } as const;
  const { row, resolve } = request(wrote);
  render(<Card row={row} />);
  expect(screen.getByRole("article").textContent).toContain(`You wrote to sender at ${new Date(NOW - HOUR).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`);
  await act(async () => { fireEvent.click(button("Answered")); });
  expect(resolve).toHaveBeenCalledWith({ id: "ask", resolution_reason: "answered in the chat" });
  expect(mocks.deliver).not.toHaveBeenCalled();
  await pass();
  cleanup();
  render(<Card row={request({ ...wrote, metadata: {} }).row} />);
  expect(screen.queryByRole("button", { name: "Answered" })).toBeNull();
});

it("opens a chat at the message that asked", async () => {
  const { row } = request({ type: "conversation", conversation: {
    agent_id: "a_sender", agent_name: "sender", session_id: "s_1", message_id: "m_1", gateway_url: "http://gateway", link: "", ask_user: null, ask_user_set_id: null,
  } });
  render(<Card row={row} />);
  fireEvent.click(button("Open chat with sender"));
  await waitFor(() => expect(mocks.openSurface).toHaveBeenCalledWith("lens.nexus", "nexus-conversation",
    expect.objectContaining({ sessionId: "s_1", focusMessage: "m_1" }), "sender"));
});

it("has nobody to ask when the system asks", () => {
  render(<Card row={request({ detail: "", agent_name: "nexus-accounts", agent_id: "", metadata: { requesterKind: "system" }, action: command as never }).row} />);
  const card = within(screen.getByRole("article"));
  expect(card.getByText("System")).toBeTruthy();
  expect(card.queryByRole("textbox")).toBeNull();
  expect(card.queryByRole("button", { name: /Ask|Open chat/ })).toBeNull();
});

it("offers no change to open while Change Management is switched off", () => {
  const { row } = request({ link: "lens://project/p/change/repo-1/branch/feat/review-routing" });
  setRegisteredExtensionDisabled("lens.activity", true);
  try {
    render(<Card row={row} />);
    expect(screen.queryByRole("button", { name: /^Open change/ })).toBeNull();
  } finally {
    setRegisteredExtensionDisabled("lens.activity", false);
  }
});

it("shows the linked change in the about strip and opens it on press", () => {
  const link = "lens://project/p/change/repo-1/branch/feat/review-routing";
  const { row } = request({
    reason: "Try it on your phone",
    detail: "Check that the top bar stays legible.",
    link,
  });
  render(<Card row={row} />);
  const aboutBtn = button("Open change: feat/review-routing");
  expect(aboutBtn.closest(".lens-need-about")).toBeTruthy();
  fireEvent.click(aboutBtn);
  expect(mocks.openSurface).toHaveBeenCalledWith(
    "lens.activity",
    "change-detail",
    { projectId: "p", repoId: "repo-1", branch: "feat/review-routing" },
    "feat/review-routing",
  );

  cleanup();
  mocks.openSurface.mockClear();
  render(<Card row={decision({ context: `Check before merging ${link}.` })} />);
  const decAboutBtn = button("Open change: feat/review-routing");
  expect(decAboutBtn.closest(".lens-need-about")).toBeTruthy();
  fireEvent.click(decAboutBtn);
  expect(mocks.openSurface).toHaveBeenCalledWith(
    "lens.activity",
    "change-detail",
    { projectId: "p", repoId: "repo-1", branch: "feat/review-routing" },
    "feat/review-routing",
  );
});
