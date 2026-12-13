// @vitest-environment jsdom
// T-981 r2 (Timber S1): a decision card's Discuss note follows Owner's routing rule of
// 2026-12-10 like every other comment surface (C40 "Sending to an agent", decision
// discussion notes): it goes to the decision's owner PLUS the agents the note itself
// @mentions, the owner first, and the saved text is led by the owner (`withOwnerLead`).
// Through the real entry: `DecisionAnswerCard` with the real `useDecisionCardSender`
// (`useDecisionNoteSender` on the real comments port and runtime bindings, the fake
// backend behind `window.lensElectron`); only the project's delivery hook is the host's
// test double, whose provider send records who was told.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentDelivery, CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { directAgentRecipient } from "@/ports/comments/CommentsPort";

const hosted = vi.hoisted(() => ({ delivery: null as unknown }));
vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  useProjectCommentDelivery: () => hosted.delivery,
}));

import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { openCommentThread } from "@/runtime/implementations/tauriDomains";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { DecisionAnswerCard } from "./DecisionAnswerCard";
import { useDecisionCardSender } from "./DecisionDiscussSlot";
import type { AdmittedDecision } from "./projectDecisions";

const backend = createFakeActionItemsBackend();
const SOURCE = "http://127.0.0.1:4100";

function agent(name: string): CommentDeliveryTarget {
  return {
    linkId: `link-${name}`,
    label: name,
    recipient: { projectId: "p1", kind: "nexus-agent", source: SOURCE, targetId: `a_${name}` },
    state: "online",
  };
}
const COORDINATOR = agent("triage");
const WORKER = agent("bravo");
const RAY = agent("ray");

function delivery(): CommentDelivery & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async () => ({ status: "accepted" as const, providerId: "lens.nexus", messageId: `m_${send.mock.calls.length}` }));
  // A decision's owner is its project manager (Owner 12-10).
  return {
    targets: [COORDINATOR, WORKER, RAY], projectManagerLinkId: COORDINATOR.linkId, ownerLinkId: COORDINATOR.linkId,
    unavailableReason: null, send,
  } as never;
}

function wire(command: string) {
  return backend.state.calls.filter((call) => call.command === command).map((call) => call.args);
}

/** Who the note was recorded as sent to (`comments.entry_address`), by label. */
function admitted(): string[] {
  return wire("comments.entry_address").flatMap((call) =>
    (call as { recipients: { label: string }[] }).recipients.map((recipient) => recipient.label));
}

/** What was saved, addressed and handed to the provider, in order. */
function outcome(host: ReturnType<typeof delivery>) {
  return {
    bodies: wire("comments.entry_append").map((call) => (call as { body: string }).body),
    admitted: admitted(),
    sent: host.send.mock.calls.map(([target]) => (target as CommentDeliveryTarget).linkId),
  };
}

/** The sends settle (the card has said "Sent to"); let any further send start. */
async function settled(host: ReturnType<typeof delivery>) {
  await waitFor(() => expect(host.send).toHaveBeenCalled());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function admittedOf(decision: { id: string; ref: string }): AdmittedDecision {
  return {
    id: decision.id, ref: decision.ref, projectId: "p1", title: "Pick a database", context: "", recommendation: "",
    options: [{ key: "a", label: "SQLite", description: "", recommended: true }],
    askedBy: { type: "agent", id: "triage", label: "triage" }, createdAt: 1, revision: 1,
  };
}

function Card({ decision }: { decision: AdmittedDecision }) {
  const sender = useDecisionCardSender(decision);
  return <DecisionAnswerCard decision={decision} baseId="r2" answer={vi.fn() as never} sender={sender} />;
}

async function discuss(decision: AdmittedDecision, text: string) {
  render(<Card decision={decision} />);
  // The card names the owner once the thread and the delivery are read.
  fireEvent.click(await screen.findByRole("button", { name: "Discuss" }));
  const box = await screen.findByRole("textbox", { name: `Question or comment on ${decision.ref}` });
  fireEvent.change(box, { target: { value: text } });
  // T-981 r3 (prism R2): the Send names the whole audience before it is pressed, owner first.
  const ask = await screen.findByRole("button", { name: /^Ask trisha(, [^,]+)*, keep open$/ });
  await act(async () => {
    fireEvent.click(ask);
  });
  await waitFor(() => expect(screen.getByRole("status").textContent ?? "").toMatch(/^Sent to/));
}

beforeEach(() => {
  backend.reset();
  backend.install();
  installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));
  hosted.delivery = delivery();
});

afterEach(async () => {
  backend.comments.reset();
  cleanup();
  delete window.lensElectron;
  vi.restoreAllMocks();
});

describe("a decision card's Discuss note goes to the owner plus the note's own @mentions (Architect S1)", () => {
  it("review: Discuss sends to the owner and an explicitly mentioned unlinked roster agent", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const direct = { providerId: "lens.nexus", gatewayUrl: SOURCE, agentId: "a_outside", node: null };
    const recipient = directAgentRecipient(direct);
    const outside: CommentDeliveryTarget = {
      direct, recipient, unlinked: true, label: "outside", state: "online",
      linkId: JSON.stringify([recipient.kind, recipient.source, recipient.targetId]),
    };
    const host = { ...delivery(), rosterTargets: [outside] };
    hosted.delivery = host;
    render(<Card decision={admittedOf(seeded)} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discuss" }));
    const box = await screen.findByRole("textbox", { name: `Question or comment on ${seeded.ref}` });
    fireEvent.change(box, { target: { value: "@outside please weigh in" } });
    await act(async () => {
      fireEvent.click(await screen.findByRole("button", { name: /^Ask .*keep open$/ }));
    });
    const status = () => (screen.queryByRole("alert") ?? screen.queryByRole("status"))?.textContent;
    await waitFor(() => expect(status()).toMatch(/^(Sent to |Saved in the thread, not sent:)/));
    expect({
      status: status(),
      // A direct (roster) target's recipient id is its encoded endpoint; its agent id is `direct.agentId`.
      sent: host.send.mock.calls.map(([target]) =>
        (target as CommentDeliveryTarget).direct?.agentId ?? (target as CommentDeliveryTarget).recipient.targetId),
    }).toEqual({ status: expect.stringMatching(/^Sent to/), sent: ["a_triage", "a_outside"] });
    // The exact roster target was sent to, not a namesake.
    expect((host.send.mock.calls[1]![0] as CommentDeliveryTarget).linkId).toBe(outside.linkId);
  });

  it("12-10: a mention replaced by a live namesake between typing and Send reaches the current agent, with no warning", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const decision = admittedOf(seeded);
    const makeOutside = (agentId: string): CommentDeliveryTarget => {
      const direct = { providerId: "lens.nexus", gatewayUrl: SOURCE, agentId, node: null };
      const recipient = directAgentRecipient(direct);
      return { direct, recipient, label: "outside", state: "online", unlinked: true,
        linkId: JSON.stringify([recipient.kind, recipient.source, recipient.targetId]) };
    };
    const host = { ...delivery(), rosterTargets: [makeOutside("a_original")] };
    hosted.delivery = host;
    const view = render(<Card decision={decision} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discuss" }));
    const box = await screen.findByRole("textbox", { name: `Question or comment on ${seeded.ref}` });
    fireEvent.change(box, { target: { value: "@outside please weigh in" } });
    await screen.findByRole("button", { name: "Ask triage, outside, keep open" });

    // Typed; then the host's delivery changes: "outside" is now another live agent.
    hosted.delivery = { ...host, rosterTargets: [makeOutside("a_replacement")] };
    view.rerender(<Card decision={decision} />);
    expect((box as HTMLTextAreaElement).value).toBe("@outside please weigh in");
    expect(screen.queryByText(/now a different link|was replaced/)).toBeNull();
    const ask = await screen.findByRole("button", { name: "Ask triage, outside, keep open" });
    expect((ask as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { fireEvent.click(ask); });
    await waitFor(() => expect(screen.getByRole("status").textContent ?? "").toMatch(/^Sent to/));
    expect(host.send.mock.calls.map(([target]) => {
      const chosen = target as CommentDeliveryTarget;
      return chosen.direct?.agentId ?? chosen.recipient.targetId;
    })).toEqual(["a_triage", "a_replacement"]);
    expect(wire("comments.entry_append").map((call) => (call as { body: string }).body)).toEqual(["@triage @outside please weigh in"]);
  });

  it("start path: a first note that mentions @worker reaches coordinator (the owner, first) and worker; the saved text leads with @coordinator", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const host = hosted.delivery as ReturnType<typeof delivery>;
    await discuss(admittedOf(seeded), "@bravo please weigh in");
    expect(wire("comments.thread_open")).toHaveLength(1);
    await settled(host);
    expect(outcome(host)).toEqual({
      bodies: ["@triage @bravo please weigh in"], admitted: ["triage", "bravo"], sent: [COORDINATOR.linkId, WORKER.linkId],
    });
    // Ray is linked but not mentioned: never a recipient.
    expect(admitted()).not.toContain("ray");
  });

  it("append path: a note on the decision's open thread that mentions @worker reaches coordinator and worker, nobody else", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const thread = await openCommentThread({ kind: "decision", v: 1, decisionId: seeded.id });
    const host = hosted.delivery as ReturnType<typeof delivery>;
    backend.state.calls.length = 0;
    await discuss(admittedOf(seeded), "Can (@bravo) check the migration?");
    expect(wire("comments.thread_open")).toEqual([]);
    expect(wire("comments.entry_append").map((call) => (call as { thread_id: string }).thread_id)).toEqual([thread.id]);
    await settled(host);
    expect(outcome(host)).toEqual({
      bodies: ["@triage Can (@bravo) check the migration?"], admitted: ["triage", "bravo"], sent: [COORDINATOR.linkId, WORKER.linkId],
    });
  });

  it("a note that mentions nobody else still goes to the owner only, and a typed owner mention stays where it was written", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const host = hosted.delivery as ReturnType<typeof delivery>;
    await discuss(admittedOf(seeded), "Thanks @triage, go ahead");
    await settled(host);
    expect(outcome(host)).toEqual({ bodies: ["Thanks @triage, go ahead"], admitted: ["triage"], sent: [COORDINATOR.linkId] });
  });
});

// T-981 r2.1: the card's status line shows every agent the note went to, the owner first,
// each as its avatar and @name (Lens: visual, not wordy).
describe("the Discuss status line names every recipient, owner first", () => {
  it("review: Discuss shows the resolved mentioned recipient before sending", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const host = hosted.delivery as ReturnType<typeof delivery>;
    const { container } = render(<Card decision={admittedOf(seeded)} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discuss" }));
    const box = await screen.findByRole("textbox", { name: `Question or comment on ${seeded.ref}` });
    fireEvent.change(box, { target: { value: "@bravo please weigh in" } });
    const submit = await screen.findByRole("button", { name: /^Ask .*keep open$/ });
    expect(host.send).not.toHaveBeenCalled();
    // Authored text by itself does not identify a resolved agent.
    const beforeSend = container.querySelector(".lens-decision-compose")!.cloneNode(true) as HTMLElement;
    beforeSend.querySelector("textarea")?.remove();
    await act(async () => { fireEvent.click(submit); });
    await waitFor(() => expect(admitted()).toEqual(["triage", "bravo"]));
    expect(beforeSend.textContent).toMatch(/\bbob\b/i);
  });

  it("a note to coordinator (owner) and @worker says it was sent to @coordinator and @worker, in that order", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const host = hosted.delivery as ReturnType<typeof delivery>;
    await discuss(admittedOf(seeded), "@bravo please weigh in");
    await settled(host);
    const status = screen.getByRole("status");
    await waitFor(() => expect([...status.querySelectorAll("[data-recipient]")].map((chip) => chip.textContent)).toEqual(["@triage", "@bravo"]));
    // Each recipient carries its avatar.
    for (const chip of status.querySelectorAll("[data-recipient]")) expect(chip.querySelector(".lens-decision-recipient-avatar")).toBeTruthy();
    expect(status.textContent).toMatch(/^Sent to/);
  });

  it("a note to the owner alone names only the owner", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const host = hosted.delivery as ReturnType<typeof delivery>;
    await discuss(admittedOf(seeded), "go ahead");
    await settled(host);
    const status = screen.getByRole("status");
    await waitFor(() => expect([...status.querySelectorAll("[data-recipient]")].map((chip) => chip.textContent)).toEqual(["@triage"]));
  });
});

// T-981 r3 (prism R2): the audience shows on Send before it is pressed, and only the agents the
// text names: with no mention, the owner alone; with @bravo, the owner then bravo.
describe("the Discuss Send names its exact audience before it is pressed", () => {
  it("owner alone with no mention; owner then worker once @worker is typed; owner alone again once it is deleted", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    render(<Card decision={admittedOf(seeded)} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discuss" }));
    const box = await screen.findByRole("textbox", { name: `Question or comment on ${seeded.ref}` });
    fireEvent.change(box, { target: { value: "go ahead" } });
    expect(await screen.findByRole("button", { name: "Ask triage, keep open" })).toBeTruthy();
    fireEvent.change(box, { target: { value: "go ahead @bravo" } });
    expect(await screen.findByRole("button", { name: "Ask triage, bravo, keep open" })).toBeTruthy();
    fireEvent.change(box, { target: { value: "go ahead" } });
    expect(await screen.findByRole("button", { name: "Ask triage, keep open" })).toBeTruthy();
    expect((hosted.delivery as ReturnType<typeof delivery>).send).not.toHaveBeenCalled();
  });
});

// T-981 (Owner 12-10): no replaced-mention warning and no disabled Send; after Send the card shows
// Nexus's per-recipient result, and nothing is retried.
describe("the Discuss card shows Nexus's answer per recipient, no Retry (12-10)", () => {
  it("a mentioned agent removed before Send: says @worker isn't a live agent, still sends to the owner, Send never disabled", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const decision = admittedOf(seeded);
    const host = hosted.delivery as ReturnType<typeof delivery>;
    const view = render(<Card decision={decision} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discuss" }));
    const box = await screen.findByRole("textbox", { name: `Question or comment on ${seeded.ref}` });
    fireEvent.change(box, { target: { value: "@bravo please look" } });
    await screen.findByRole("button", { name: "Ask triage, bravo, keep open" });
    hosted.delivery = { ...host, targets: [COORDINATOR, RAY] };
    view.rerender(<Card decision={decision} />);
    const ask = await screen.findByRole("button", { name: "Ask triage, keep open" });
    expect((ask as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { fireEvent.click(ask); });
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(alert.textContent ?? "").toContain("@bravo isn't a live agent."));
    expect([...alert.querySelectorAll("[data-recipient]")].map((chip) => chip.textContent)).toEqual(["@triage"]);
    expect(host.send.mock.calls.map(([target]) => (target as CommentDeliveryTarget).linkId)).toEqual([COORDINATOR.linkId]);
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
  });

  it("a Nexus error for worker is shown with its text, coordinator is sent, no Retry and no second send", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const host = hosted.delivery as ReturnType<typeof delivery>;
    host.send.mockImplementation(async (target: CommentDeliveryTarget) =>
      target.linkId === WORKER.linkId
        ? { status: "refused", reason: "bravo's session is closed" }
        : { status: "accepted", providerId: "lens.nexus", messageId: "m_1" });
    render(<Card decision={admittedOf(seeded)} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discuss" }));
    fireEvent.change(await screen.findByRole("textbox", { name: `Question or comment on ${seeded.ref}` }), {
      target: { value: "@bravo please look" },
    });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Ask triage, bravo, keep open" })); });
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(alert.textContent ?? "").toContain("Not sent to @bravo: bravo's session is closed"));
    expect(alert.textContent).toMatch(/^Sent to @trisha/);
    expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(host.send.mock.calls.map(([target]) => (target as CommentDeliveryTarget).linkId)).toEqual([COORDINATOR.linkId, WORKER.linkId]);
  });

  it("the owner's id is not a live agent at Send: shown not reachable, the mention still sent, never a namesake", async () => {
    const seeded = backend.seedDecision({ project_id: "p1", title: "Pick a database" });
    const host = hosted.delivery as ReturnType<typeof delivery>;
    const namesake: CommentDeliveryTarget = { ...agent("triage"), linkId: "link-triage-2",
      recipient: { ...COORDINATOR.recipient, targetId: "a_triage_other" } };
    hosted.delivery = { ...host, targets: [namesake, WORKER], projectManagerLinkId: null, ownerLinkId: null, ownerId: "a_triage" };
    render(<Card decision={admittedOf(seeded)} />);
    fireEvent.click(await screen.findByRole("button", { name: "Discuss" }));
    fireEvent.change(await screen.findByRole("textbox", { name: `Question or comment on ${seeded.ref}` }), {
      target: { value: "@bravo please look" },
    });
    await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Ask bravo, keep open" })); });
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(alert.textContent ?? "").toContain("The owner Unknown agent isn't a live agent"));
    // Never the raw id inline (coordinator 12-10).
    expect(alert.textContent ?? "").not.toContain("a_triage");
    expect([...alert.querySelectorAll("[data-recipient]")].map((chip) => chip.textContent)).toEqual(["@bravo"]);
    expect(host.send.mock.calls.map(([target]) => (target as CommentDeliveryTarget).recipient.targetId)).toEqual(["a_bravo"]);
  });
});
