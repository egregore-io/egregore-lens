// @vitest-environment jsdom
// The Decisions tab's "Needs you" panel (C35, C43 S7a): compact cards in the
// dashboard's console-panel family, state by icon and chip with explicit
// accessible names, detail behind a closed disclosure, and NO write
// affordance of any kind. Counts are the backend's: confirmed zero, unknown
// and not-current never look alike.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { useState } from "react";
import type {
  AdmittedDecision,
  DecidedDecision,
  DecidedView,
  DecisionNoteSender,
  DecisionNotice,
  NeedsYouView,
  UseDecisionNoteSender,
} from "./projectDecisions";
import type { ProjectOpenDecisions } from "./useProjectOpenDecisions";
import { ProjectNeedsYouPanel } from "./ProjectNeedsYouPanel";

afterEach(cleanup);

function admitted(ref: string, overrides: Partial<AdmittedDecision> = {}): AdmittedDecision {
  return Object.freeze({
    id: `id-${ref}`,
    ref,
    projectId: "p1",
    title: `Question ${ref}`,
    context: "Line one\n**not markdown**",
    options: Object.freeze([
      Object.freeze({ key: "a", label: "Ship now", description: "Today, before the editor.", recommended: true }),
      Object.freeze({ key: "b", label: "Wait for editor", description: "", recommended: false }),
    ]),
    recommendation: "Smaller risk.",
    askedBy: Object.freeze({ type: "user" as const, id: "user", label: "User" }),
    createdAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
    revision: 1,
    ...overrides,
  });
}

function current(decisions: AdmittedDecision[], openTotal = decisions.length): NeedsYouView {
  return Object.freeze({ state: "current" as const, decisions: Object.freeze(decisions), openTotal, readAt: Date.now() });
}

const NO_DECIDED: DecidedView = Object.freeze({ state: "unavailable" as const });

type Base = Omit<ProjectOpenDecisions, "notice" | "setNotice">;

/** The panel with the hook's notice state held as the hook holds it. */
function Harness({ base, useNoteSender }: { base: Base; useNoteSender?: UseDecisionNoteSender }) {
  const [notice, setNotice] = useState<DecisionNotice | null>(null);
  return <ProjectNeedsYouPanel decisions={{ ...base, notice, setNotice }} useNoteSender={useNoteSender} />;
}

function panel(
  view: NeedsYouView,
  retry: (() => void) | null = null,
  more: Partial<ProjectOpenDecisions> = {},
) {
  return render(
    <Harness base={{ view, retry, answer: null, reopen: null, remove: null, decided: NO_DECIDED, retryDecided: null, ...more }} />,
  );
}

function decidedRow(ref: string, overrides: Partial<DecidedDecision> = {}): DecidedDecision {
  return Object.freeze({
    id: `id-${ref}`,
    ref,
    title: `Question ${ref}`,
    answer: "(a) Ship now",
    note: "",
    decidedAt: Date.now() - 60 * 60 * 1000,
    revision: 2,
    ...overrides,
  });
}

describe("ProjectNeedsYouPanel", () => {
  it("shows each open decision as a card: alias, title, options with the recommended one named, age", () => {
    panel(current([admitted("D-3"), admitted("D-5")], 2));
    const section = screen.getByRole("region", { name: "Open decisions" });
    expect(within(section).getByRole("heading", { level: 2, name: "Open decisions" })).toBeTruthy();
    expect(within(section).getByText("decisions · oldest first")).toBeTruthy();
    expect(within(section).getByRole("img", { name: "2 open decisions" }).textContent).toBe("2 open");
    const list = within(section).getByRole("list", { name: "Open decisions, oldest first" });
    const cards = within(list).getAllByRole("article");
    expect(cards.map((card) => card.getAttribute("aria-labelledby") && card)).toHaveLength(2);
    const card = screen.getByRole("article", { name: "D-3 Question D-3" });
    expect(within(card).getByRole("heading", { level: 3, name: "Question D-3" })).toBeTruthy();
    const options = within(card).getByRole("list", { name: "Options for D-3" });
    expect(within(options).getByRole("listitem", { name: "(a) Ship now, recommended" })).toBeTruthy();
    expect(within(options).getByRole("listitem", { name: "(b) Wait for editor" })).toBeTruthy();
    const time = card.querySelector("time");
    expect(time?.getAttribute("dateTime")).toMatch(/^\d{4}-/);
    expect(time?.textContent).toBe("2d");
    // Backend order kept: D-n ascending.
    expect(cards.map((entry) => within(entry).getByRole("heading", { level: 3 }).textContent)).toEqual([
      "Question D-3",
      "Question D-5",
    ]);
  });

  it("keeps the detail behind a closed disclosure, opened from its native summary", () => {
    panel(current([admitted("D-3")]));
    const card = screen.getByRole("article", { name: "D-3 Question D-3" });
    const details = card.querySelector("details")!;
    const summary = details.querySelector("summary")!;
    expect(details.open).toBe(false);
    expect(summary.textContent).toContain("Details");
    expect(summary.textContent).toContain("2 options");
    summary.focus();
    expect(document.activeElement).toBe(summary);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(document.activeElement).toBe(summary);
    const body = within(details).getByRole("region", { name: "Details of D-3" });
    expect(body.getAttribute("tabindex")).toBe("0");
    expect(body.textContent).toContain("Asked by User");
    // Context is plain text, never markdown.
    expect(within(body).getByText(/\*\*not markdown\*\*/)).toBeTruthy();
    expect(body.textContent).toContain("Today, before the editor.");
    expect(body.textContent).toContain("Smaller risk.");
  });

  it("says '+N more' from the backend's total as plain text with an explanation", () => {
    const five = ["D-1", "D-2", "D-3", "D-4", "D-5"].map((ref) => admitted(ref));
    panel(current(five, 7));
    expect(screen.getByRole("img", { name: "7 open decisions" })).toBeTruthy();
    const more = screen.getByText("+2 more");
    expect(more.closest("button, a")).toBeNull();
    expect(more.parentElement?.textContent).toMatch(/full Decisions list is not built yet/);
    cleanup();
    panel(current(five, 5));
    expect(screen.queryByText(/more$/)).toBeNull();
  });

  it("shows a confirmed zero as one quiet line with no badge", () => {
    panel(current([], 0));
    const section = screen.getByRole("region", { name: "Open decisions" });
    expect(section.classList.contains("lens-projects-widget-collapsed")).toBe(true);
    expect(section.querySelector("header")?.title).toMatch(/No open decisions/);
    expect(section.getAttribute("aria-description")).toBe(section.querySelector("header")?.title);
    expect(section.children).toHaveLength(1);
    expect(within(section).getByText("No open decisions").className).toContain("visually-hidden");
    expect(screen.queryByRole("img", { name: /^\d+ open decision/ })).toBeNull();
    expect(section.querySelector("header")?.title).toMatch(/Decisions can't arrive yet/);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows loading with no number", () => {
    panel({ state: "loading" });
    expect(screen.getByRole("status", { name: "Loading decisions…" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Open decisions unknown" }).textContent).toBe("?");
    expect(screen.queryByText(/\d+ open/)).toBeNull();
  });

  it("shows a failed first read as unknown with an alert and Retry", () => {
    const retry = vi.fn();
    panel({ state: "failed", error: "database is locked" }, retry);
    expect(screen.getByRole("img", { name: "Open decisions unknown" })).toBeTruthy();
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Couldn't read decisions.");
    const button = within(alert).getByRole("button", { name: "Retry" });
    expect(button.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(
      "database is locked",
    );
    fireEvent.click(button);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("No open decisions")).toBeNull();
  });

  it("keeps stale rows and the last total, marked not current, never zero", () => {
    const retry = vi.fn();
    panel(
      Object.freeze({
        state: "stale" as const,
        decisions: Object.freeze([admitted("D-3")]),
        openTotal: 3,
        readAt: Date.now(),
        error: "Backend offline",
      }),
      retry,
    );
    expect(screen.getByRole("img", { name: "3 open decisions, not current" }).textContent).toBe("3 open");
    expect(screen.getByRole("article", { name: "D-3 Question D-3" })).toBeTruthy();
    expect(screen.getByRole("list", { name: "Open decisions, oldest first" }).getAttribute("data-stale")).toBe("true");
    const stale = screen.getByRole("button", { name: /^Not current, last read .+\. Retry$/ });
    expect(document.getElementById(stale.getAttribute("aria-describedby")!)?.textContent).toBe("Backend offline");
    fireEvent.click(stale);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("No open decisions")).toBeNull();
  });

  it("shows unavailable as an alert without a number or Retry", () => {
    panel({ state: "unavailable" });
    expect(screen.getByRole("alert").textContent).toContain("Decisions are not available in this window.");
    expect(screen.getByRole("img", { name: "Open decisions unknown" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("has no write control when this window has no write door", () => {
    panel(current([admitted("D-3"), admitted("D-4", { options: Object.freeze([]) })], 2));
    for (const role of ["button", "link", "radio", "checkbox", "textbox", "combobox"] as const) {
      expect(
        screen.queryAllByRole(role).filter((element) =>
          /approve|change|discuss|reopen|withdraw|new|answer|decide/i.test(element.getAttribute("aria-label") ?? element.textContent ?? ""),
        ),
      ).toEqual([]);
    }
    expect(screen.queryAllByRole("radio")).toEqual([]);
    expect(screen.queryAllByRole("textbox")).toEqual([]);
    expect(document.querySelectorAll("textarea, input, select, form")).toHaveLength(0);
  });

  describe("answering", () => {
    type Sent = Awaited<ReturnType<DecisionNoteSender["send"]>>;
    type TestSender = {
      recipientLabel: string | null;
      recipientKey?: string | null;
      reason?: string | null;
      send: Mock<(text: string, expected?: { recipientKey: string | null }) => Promise<Sent>>;
    };
    const sender = (over: Partial<TestSender> = {}): TestSender => ({
      recipientLabel: "triage",
      recipientKey: "link-triage",
      send: vi.fn(async (_text: string): Promise<Sent> => ({ ok: true, threadRef: "D-3/TH-1" })),
      ...over,
    });
    type Answer = NonNullable<ProjectOpenDecisions["answer"]>;
    function actionable(
      answer: Answer,
      given: TestSender | null = sender(),
      shown = admitted("D-3", { revision: 4 }),
      more: Partial<ProjectOpenDecisions> = {},
    ) {
      const useNoteSender = () => given;
      render(
        <Harness
          base={{ view: current([shown]), retry: null, answer, reopen: null, remove: null, decided: NO_DECIDED, retryDecided: null, ...more }}
          useNoteSender={useNoteSender}
        />,
      );
      return { shown, given };
    }
    // A tile, never the Send button that names it.
    const tile = (name: RegExp) => within(screen.getByRole("group", { name: /^Options for / })).getByRole("button", { name });

    it("shows the question in full with its options as tiles, the recommended one marked, and no text box", () => {
      actionable(vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      }));
      const card = screen.getByRole("article", { name: "D-3 Question D-3" });
      expect(within(card).getByText(/Line one/)).toBeTruthy();
      expect(within(card).getByText("Smaller risk.")).toBeTruthy();
      const options = within(card).getByRole("group", { name: "Options for D-3" });
      expect(within(options).getAllByRole("button")).toHaveLength(2);
      expect(within(tile(/Ship now/)).getByText("Recommended")).toBeTruthy();
      expect(within(tile(/Ship now/)).getByText("Today, before the editor.")).toBeTruthy();
      // A fresh card: Approve is chosen, the note box is hidden, Send says what it records.
      expect(within(card).queryAllByRole("textbox")).toHaveLength(0);
      expect(within(card).getByRole("button", { name: "Approve" }).getAttribute("aria-pressed")).toBe("true");
      expect(within(card).getByRole("button", { name: "Approve A: Ship now (recommended)" })).toBeTruthy();
      expect(within(card).getByRole("button", { name: "Add a note" })).toBeTruthy();
      expect(within(card).getByText("triage is told once it is recorded.")).toBeTruthy();
    });

    it("a picked tile shows as picked, names itself on Send, and Send records THAT tile", async () => {
      const answer = vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      });
      const { shown, given } = actionable(answer);
      fireEvent.click(tile(/Wait for editor/));
      expect(tile(/Wait for editor/).getAttribute("aria-pressed")).toBe("true");
      expect(tile(/Ship now/).getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(screen.getByRole("button", { name: "Approve B: Wait for editor" }));
      await screen.findByText("D-3 recorded and accepted by the bus for triage.");
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer).toHaveBeenCalledWith(shown, { kind: "option", key: "b", note: "" }, expect.any(Function));
      expect(given!.send).toHaveBeenCalledWith("Decided D-3: (b) Wait for editor", { recipientKey: "link-triage", purpose: "outcome", revision: expect.any(Number) });
    });

    it("a picked tile with a note records the tile with the note", async () => {
      const answer = vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      });
      const { shown, given } = actionable(answer);
      fireEvent.click(tile(/Wait for editor/));
      fireEvent.click(screen.getByRole("button", { name: "Add a note" }));
      const box = screen.getByRole("textbox", { name: "Note on D-3" });
      expect(document.activeElement).toBe(box);
      fireEvent.change(box, { target: { value: " after the demo " } });
      // Typing never changes the mode by itself.
      expect(screen.getByRole("button", { name: "Approve" }).getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Approve B: Wait for editor, with note" }));
      await screen.findByText("D-3 recorded and accepted by the bus for triage.");
      expect(answer).toHaveBeenCalledWith(shown, { kind: "option", key: "b", note: "after the demo" }, expect.any(Function));
      expect(given!.send).toHaveBeenCalledWith("Decided D-3: (b) Wait for editor. Note: after the demo", { recipientKey: "link-triage", purpose: "outcome", revision: expect.any(Number) });
    });

    it("approves the recommended option only when Send says so, and picking twice unpicks", async () => {
      const answer = vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      });
      const { shown } = actionable(answer);
      fireEvent.click(tile(/Wait for editor/));
      fireEvent.click(tile(/Wait for editor/));
      expect(tile(/Wait for editor/).getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(screen.getByRole("button", { name: "Approve A: Ship now (recommended)" }));
      await screen.findByText("D-3 recorded and accepted by the bus for triage.");
      expect(answer).toHaveBeenCalledWith(shown, { kind: "approve", note: "" }, expect.any(Function));
    });

    it("a note typed under Approve with no tile picked says on Send that it approves the recommended option", () => {
      actionable(vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      }));
      fireEvent.click(screen.getByRole("button", { name: "Add a note" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Note on D-3" }), { target: { value: "several" } });
      expect(screen.getByRole("button", { name: "Approve" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: "Approve A: Ship now (recommended), with note" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /^Record and send/ })).toBeNull();
    });

    it("with no option recommended and none picked, Send is not offered until a tile is picked", async () => {
      const answer = vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      });
      const plain = admitted("D-3", {
        revision: 4,
        options: Object.freeze([
          Object.freeze({ key: "a", label: "Ship", description: "", recommended: false }),
          Object.freeze({ key: "b", label: "Hold", description: "", recommended: false }),
        ]),
      });
      actionable(answer, sender(), plain);
      const send = screen.getByRole("button", { name: "Pick an option" });
      expect((send as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(tile(/Hold/));
      fireEvent.click(screen.getByRole("button", { name: "Approve B: Hold" }));
      await screen.findByText("D-3 recorded and accepted by the bus for triage.");
      expect(answer).toHaveBeenCalledWith(plain, { kind: "option", key: "b", note: "" }, expect.any(Function));
    });

    it("Change reveals the box, focused; Send records the typed text as the answer and needs some", async () => {
      const answer = vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      });
      const { shown, given } = actionable(answer);
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      const box = screen.getByRole("textbox", { name: "Your answer to D-3" });
      expect(document.activeElement).toBe(box);
      fireEvent.click(screen.getByRole("button", { name: "Record my answer" }));
      expect((await screen.findByRole("alert")).textContent).toBe("Write your answer first.");
      expect(answer).not.toHaveBeenCalled();
      fireEvent.change(box, { target: { value: "Neither, park it" } });
      expect(screen.getByRole("button", { name: "Change" }).getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(screen.getByRole("button", { name: "Record my answer" }));
      await screen.findByText("D-3 recorded and accepted by the bus for triage.");
      expect(answer).toHaveBeenCalledWith(shown, { kind: "text", text: "Neither, park it" }, expect.any(Function));
      expect(given!.send).toHaveBeenCalledWith("Decided D-3: Neither, park it", { recipientKey: "link-triage", purpose: "outcome", revision: expect.any(Number) });
    });

    it("Discuss reveals the box, focused; its Send says the decision stays open, records nothing, and Approve comes back", async () => {
      const answer = vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      });
      // T-981 (Owner 12-10): the sender reports who Nexus accepted it for.
      const { given } = actionable(answer, sender({
        send: vi.fn(async (_text: string): Promise<Sent> => ({ ok: true, threadRef: "D-3/TH-1", sentTo: ["triage"] })),
      }));
      fireEvent.click(tile(/Wait for editor/));
      fireEvent.click(screen.getByRole("button", { name: "Discuss" }));
      const box = screen.getByRole("textbox", { name: "Question or comment on D-3" });
      expect(document.activeElement).toBe(box);
      fireEvent.change(box, { target: { value: "Why not Friday?" } });
      fireEvent.click(screen.getByRole("button", { name: "Ask triage, keep open" }));
      // T-981 r2.1: each recipient Nexus accepted shows as an avatar chip ("@triage").
      const sentLine = await screen.findByText((_, element) =>
        Boolean(element?.matches(".lens-decision-status") && element.textContent === "Sent to @triage (D-3/TH-1). The decision stays open."));
      expect([...sentLine.querySelectorAll("[data-recipient]")].map((chip) => chip.textContent)).toEqual(["@triage"]);
      // No click key: the send resolves who it goes to from live data (T-981, Owner 12-10).
      expect(given!.send).toHaveBeenCalledWith("Why not Friday?");
      expect(answer).not.toHaveBeenCalled();
      // After the send: Approve again, the box hidden, nothing picked.
      expect(screen.getByRole("button", { name: "Approve" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.queryAllByRole("textbox")).toHaveLength(0);
      expect(tile(/Wait for editor/).getAttribute("aria-pressed")).toBe("false");
      expect(screen.getByRole("button", { name: "Approve A: Ship now (recommended)" })).toBeTruthy();
    });

    it("Discuss saved in the thread but not delivered also clears the box and comes back to Approve; unsaved keeps the words", async () => {
      const answer = vi.fn<Answer>(async () => ({ ok: true }));
      const saved = sender({ send: vi.fn(async (_text: string): Promise<Sent> => ({ ok: false, message: "Linked on another Gateway", saved: true })) });
      actionable(answer, saved);
      fireEvent.click(screen.getByRole("button", { name: "Discuss" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Question or comment on D-3" }), { target: { value: "Why?" } });
      fireEvent.click(screen.getByRole("button", { name: "Ask triage, keep open" }));
      expect((await screen.findByRole("alert")).textContent).toBe("Saved in the thread, not sent: Linked on another Gateway");
      expect(screen.getByRole("button", { name: "Approve" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.queryAllByRole("textbox")).toHaveLength(0);
      cleanup();
      const lost = sender({ send: vi.fn(async (_text: string): Promise<Sent> => ({ ok: false, message: "offline", saved: false })) });
      actionable(answer, lost);
      fireEvent.click(screen.getByRole("button", { name: "Discuss" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Question or comment on D-3" }), { target: { value: "Why?" } });
      fireEvent.click(screen.getByRole("button", { name: "Ask triage, keep open" }));
      expect((await screen.findByRole("alert")).textContent).toBe("Not sent: offline");
      expect(screen.getByRole("button", { name: "Discuss" }).getAttribute("aria-pressed")).toBe("true");
      expect((screen.getByRole("textbox", { name: "Question or comment on D-3" }) as HTMLTextAreaElement).value).toBe("Why?");
      expect(answer).not.toHaveBeenCalled();
    });

    it("Approve hides an empty box again, and keeps a box that has words in it", () => {
      actionable(vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      }));
      fireEvent.click(screen.getByRole("button", { name: "Discuss" }));
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect(screen.queryAllByRole("textbox")).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Your answer to D-3" }), { target: { value: "Later" } });
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      expect((screen.getByRole("textbox", { name: "Note on D-3" }) as HTMLTextAreaElement).value).toBe("Later");
      expect(screen.getByRole("button", { name: "Approve A: Ship now (recommended), with note" })).toBeTruthy();
      // A tile click also chooses Approve.
      fireEvent.click(screen.getByRole("button", { name: "Discuss" }));
      fireEvent.click(tile(/Wait for editor/));
      expect(screen.getByRole("button", { name: "Approve" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: "Approve B: Wait for editor, with note" })).toBeTruthy();
    });

    it("each card starts on Approve whatever another card was left on", () => {
      const useNoteSender = () => sender();
      const answer = vi.fn<Answer>(async () => ({ ok: true }));
      render(
        <Harness
          base={{ view: current([admitted("D-3"), admitted("D-4")]), retry: null, answer, reopen: null, remove: null, decided: NO_DECIDED, retryDecided: null }}
          useNoteSender={useNoteSender}
        />,
      );
      const first = screen.getByRole("article", { name: "D-3 Question D-3" });
      const second = screen.getByRole("article", { name: "D-4 Question D-4" });
      fireEvent.click(within(first).getByRole("button", { name: "Discuss" }));
      expect(within(second).getByRole("button", { name: "Approve" }).getAttribute("aria-pressed")).toBe("true");
      expect(within(second).queryAllByRole("textbox")).toHaveLength(0);
    });

    it("says what the store refused and sends nothing; says when the answer was recorded but not delivered", async () => {
      const refused = vi.fn<Answer>(async () => ({ ok: false, message: "D-3 changed while you were looking at it." }));
      const first = actionable(refused);
      fireEvent.click(tile(/Ship now/));
      fireEvent.click(screen.getByRole("button", { name: "Approve A: Ship now" }));
      expect((await screen.findByRole("alert")).textContent).toBe("Not recorded: D-3 changed while you were looking at it.");
      expect(first.given!.send).not.toHaveBeenCalled();
      cleanup();
      const failing = sender({ send: vi.fn(async (_text: string): Promise<Sent> => ({ ok: false, message: "triage is offline", saved: true })) });
      actionable(vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      }), failing);
      fireEvent.click(tile(/Ship now/));
      fireEvent.click(screen.getByRole("button", { name: "Approve A: Ship now" }));
      expect((await screen.findByRole("img", {name:"Decision notification needs attention"})).getAttribute("title")).toBe("triage is offline");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.getByRole("button", {name:"Retry decision notification"})).toBeTruthy();
    });

    // Owner 12-10: no sticky membership, so the card never says an agent is added to the
    // thread; it says who this answer reaches (the decision's owner), or why nobody.
    it("says who a recorded answer reaches without any adds-to-thread wording, and why there is nobody to send to", () => {
      const view = actionable(vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      }), sender());
      expect(screen.getByText("triage is told once it is recorded.")).toBeTruthy();
      expect(screen.queryByText(/will be added to this decision's thread/)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Discuss" }));
      expect(screen.getByRole("button", { name: "Ask triage, keep open" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /^Add trisha to thread/ })).toBeNull();
      void view;
      cleanup();
      actionable(vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      }), { ...sender({ recipientLabel: null }), reason: "No agent is linked to this project yet." } as TestSender);
      expect(screen.getByText("No agent is linked to this project yet.")).toBeTruthy();
    });

    it("with no agent to tell, records and says so; Discuss has nowhere to go", async () => {
      const answer = vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      });
      actionable(answer, null);
      fireEvent.click(screen.getByRole("button", { name: "Discuss" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Question or comment on D-3" }), { target: { value: "hello" } });
      fireEvent.click(screen.getByRole("button", { name: "Ask, keep open" }));
      expect((await screen.findByRole("alert")).textContent).toContain("no agent to send this to");
      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      fireEvent.click(tile(/Ship now/));
      fireEvent.click(screen.getByRole("button", { name: "Approve A: Ship now, with note" }));
      await screen.findByText("D-3 recorded. No agent to tell.");
    });
  });

  describe("the click decides who is told (review probes)", () => {
    type Sent = Awaited<ReturnType<DecisionNoteSender["send"]>>;
    type Answer = NonNullable<ProjectOpenDecisions["answer"]>;
    const base = (answer: Answer, view = current([admitted("D-3")])): Base => ({
      view, retry: null, answer, reopen: null, remove: null, decided: NO_DECIDED, retryDecided: null,
    });

    it("F1A: the recipient seen at the click is the one named and the one expected, whoever the default becomes", async () => {
      let release: (value: { ok: true }) => void = () => undefined;
      const answer = vi.fn<Answer>(async (_d, _a, once) => {
        await new Promise((resolve) => { release = resolve as (value: { ok: true }) => void; });
        await once?.();
        return { ok: true };
      });
      const sendCoordinator = vi.fn(async (_t: string, _e?: { recipientKey: string | null }): Promise<Sent> => ({ ok: false, saved: false, message: "Not sent: who this goes to changed after you clicked. Nothing was written." }));
      const sendWorker = vi.fn(async (): Promise<Sent> => ({ ok: true, threadRef: "D-3/TH-1" }));
      let now: DecisionNoteSender = { recipientLabel: "triage", recipientKey: "link-triage", send: sendCoordinator };
      const useNoteSender: UseDecisionNoteSender = () => now;
      const view = render(<Harness base={base(answer)} useNoteSender={useNoteSender} />);
      fireEvent.click(within(screen.getByRole("group", { name: "Options for D-3" })).getByRole("button", { name: /Ship now/ }));
      fireEvent.click(screen.getByRole("button", { name: "Approve A: Ship now" }));
      // The default changes to bravo while the answer is being recorded.
      now = { recipientLabel: "bravo", recipientKey: "link-bravo", send: sendWorker };
      view.rerender(<Harness base={base(answer)} useNoteSender={useNoteSender} />);
      await act(async () => { release({ ok: true }); });
      const mark = await screen.findByRole("img", {name:"Decision notification needs attention"});
      expect(mark.getAttribute("title")).toContain("who this goes to changed");
      expect(sendWorker).not.toHaveBeenCalled();
      expect(sendCoordinator).toHaveBeenCalledWith("Decided D-3: (a) Ship now", { recipientKey: "link-triage", purpose: "outcome", revision: expect.any(Number) });
    });

    it("F1B and F2: with nobody to tell at the click, Record records and never sends, whatever loads meanwhile", async () => {
      let release: (value: { ok: true }) => void = () => undefined;
      const answer = vi.fn<Answer>(async (_d, _a, once) => {
        await new Promise((resolve) => { release = resolve as (value: { ok: true }) => void; });
        await once?.();
        return { ok: true };
      });
      const send = vi.fn(async (): Promise<Sent> => ({ ok: true, threadRef: "D-3/TH-1" }));
      let now: DecisionNoteSender = { recipientLabel: null, recipientKey: null, reason: "No agent linked", send };
      const useNoteSender: UseDecisionNoteSender = () => now;
      const view = render(<Harness base={base(answer)} useNoteSender={useNoteSender} />);
      fireEvent.click(within(screen.getByRole("group", { name: "Options for D-3" })).getByRole("button", { name: /Ship now/ }));
      fireEvent.click(screen.getByRole("button", { name: "Approve A: Ship now" }));
      now = { recipientLabel: "triage", recipientKey: "link-triage", send };
      view.rerender(<Harness base={base(answer)} useNoteSender={useNoteSender} />);
      await act(async () => { release({ ok: true }); });
      await screen.findByText("D-3 recorded. No agent to tell.");
      expect(send).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("F2 (12-10): Discuss with no live recipient keeps Send enabled; the note is saved and the card says it was not sent", async () => {
      const send = vi.fn(async (_text: string): Promise<Sent> => ({
        ok: false, saved: true, message: "Saved as TH-1#1. Not sent to an agent: No agent is linked to this project yet.",
      }));
      const useNoteSender: UseDecisionNoteSender = () => ({ recipientLabel: null, reason: "No agent is linked to this project yet.", send });
      render(<Harness base={base(vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      }))} useNoteSender={useNoteSender} />);
      fireEvent.click(screen.getByRole("button", { name: "Discuss" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Question or comment on D-3" }), { target: { value: "hello" } });
      const ask = screen.getByRole("button", { name: "Ask, keep open" });
      expect((ask as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(ask);
      expect((await screen.findByRole("alert")).textContent)
        .toBe("Saved in the thread, not sent: Saved as TH-1#1. Not sent to an agent: No agent is linked to this project yet.");
      expect(send).toHaveBeenCalledWith("hello");
      expect(screen.queryByRole("button", { name: /retry/i })).toBeNull();
    });

    it("F3 and F4A: Undo outlives the last open decision, and a double click reopens once", async () => {
      let release: (value: { ok: true }) => void = () => undefined;
      const reopen = vi.fn<NonNullable<ProjectOpenDecisions["reopen"]>>(() => new Promise((resolve) => { release = resolve; }));
      const remove = vi.fn<NonNullable<ProjectOpenDecisions["remove"]>>(async () => ({ ok: true, revision: 5 }));
      const withOne: Base = { ...base(vi.fn<Answer>(async (_d, _a, once) => {
        await once?.();
        return { ok: true };
      })), reopen, remove };
      const view = render(<Harness base={withOne} />);
      fireEvent.click(screen.getByRole("button", { name: "Remove D-3 from the board" }));
      await screen.findByRole("button", { name: "Undo removing D-3" });
      // The store's next read: nothing open any more.
      view.rerender(<Harness base={{ ...withOne, view: current([], 0) }} />);
      const undo = screen.getByRole("button", { name: "Undo removing D-3" });
      fireEvent.click(undo);
      fireEvent.click(undo);
      expect(reopen).toHaveBeenCalledTimes(1);
      await act(async () => { release({ ok: true }); });
      await screen.findByText("D-3 is back on the board.");
    });
  });

  describe("removing", () => {
    it("takes a decision off the board at the revision shown and offers Undo at the revision it left", async () => {
      const remove = vi.fn<NonNullable<ProjectOpenDecisions["remove"]>>(async () => ({ ok: true, revision: 5 }));
      const reopen = vi.fn<NonNullable<ProjectOpenDecisions["reopen"]>>(async () => ({ ok: true }));
      const shown = admitted("D-3", { revision: 4 });
      render(
        <Harness
          base={{ view: current([shown]), retry: null, answer: vi.fn(async () => ({ ok: true as const })), reopen, remove, decided: NO_DECIDED, retryDecided: null }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Remove D-3 from the board" }));
      await screen.findByText(/D-3 removed from the board\./);
      expect(remove).toHaveBeenCalledWith(shown);
      fireEvent.click(screen.getByRole("button", { name: "Undo removing D-3" }));
      await screen.findByText("D-3 is back on the board.");
      expect(reopen).toHaveBeenCalledWith({ id: "id-D-3", ref: "D-3", revision: 5 });
    });

    it("says what the store refused and removes nothing; no Remove without the door", async () => {
      const remove = vi.fn<NonNullable<ProjectOpenDecisions["remove"]>>(async () => ({ ok: false, message: "D-3 changed." }));
      const view = render(
        <Harness
          base={{ view: current([admitted("D-3")]), retry: null, answer: vi.fn(async () => ({ ok: true as const })), reopen: null, remove, decided: NO_DECIDED, retryDecided: null }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Remove D-3 from the board" }));
      expect((await screen.findByRole("alert")).textContent).toBe("Not removed: D-3 changed.");
      view.unmount();
      panel(current([admitted("D-3")]));
      expect(screen.queryByRole("button", { name: "Remove D-3 from the board" })).toBeNull();
    });
  });

  describe("decided", () => {
    it("lists decided decisions with their answer and reopens the one clicked at the revision shown", async () => {
      const reopen = vi.fn(async () => ({ ok: true as const }));
      const row = decidedRow("D-2", { note: "after the demo" });
      panel(current([admitted("D-3")]), null, {
        reopen,
        decided: Object.freeze({ state: "current" as const, decisions: Object.freeze([row]), total: 1 }),
      });
      const section = screen.getByRole("region", { name: "Decided" });
      expect(within(section).getByRole("img", { name: "1 decided" })).toBeTruthy();
      // Folded by default: the count shows, the rows do not.
      expect(within(section).queryByText(/\(a\) Ship now/)).toBeNull();
      const toggle = within(section).getByRole("button", { name: "Show" });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(toggle);
      expect(within(section).getByRole("button", { name: "Hide" }).getAttribute("aria-expanded")).toBe("true");
      expect(within(section).getByText(/\(a\) Ship now/)).toBeTruthy();
      expect(within(section).getByText(/after the demo/)).toBeTruthy();
      fireEvent.click(within(section).getByRole("button", { name: "Reopen D-2" }));
      expect(reopen).toHaveBeenCalledWith(row);
      await within(section).findByText("Reopen");
    });

    it("shows the decided list under an empty Needs you, and an unknown list never as none", () => {
      const view = panel(current([], 0), null, {
        decided: Object.freeze({ state: "current" as const, decisions: Object.freeze([decidedRow("D-2")]), total: 1 }),
      });
      expect(screen.getByRole("region", { name: "Decided" })).toBeTruthy();
      view.unmount();
      panel(current([], 0), null, { decided: Object.freeze({ state: "failed" as const, error: "store busy" }) });
      const section = screen.getByRole("region", { name: "Decided" });
      expect(within(section).getByRole("img", { name: "Decided decisions unknown" })).toBeTruthy();
      fireEvent.click(within(section).getByRole("button", { name: "Show" }));
      expect(within(section).getByRole("alert").textContent).toContain("store busy");
    });

    it("shows no Decided section when none is decided or the window cannot read it", () => {
      panel(current([admitted("D-3")]), null, {
        decided: Object.freeze({ state: "current" as const, decisions: Object.freeze([]), total: 0 }),
      });
      expect(screen.queryByRole("region", { name: "Decided" })).toBeNull();
    });
  });
});
