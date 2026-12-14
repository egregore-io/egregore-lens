// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WaitingAgentRequest } from "@/ports/attention";
import { NeedsYouGroupHeading, WaitingAgentGroup, WaitingAgentToast } from "./WaitingAgentRequests";

function waiting(
  key: string,
  kind: WaitingAgentRequest["kind"] = "command",
  options: Partial<WaitingAgentRequest> = {},
): WaitingAgentRequest {
  const approval = kind === "command" || kind === "edit";
  const title = `Request ${key}`;
  return {
    key,
    kind,
    title,
    agent: { name: key, harnessLabel: "Codex" },
    projectId: "lens",
    project: { name: "Lens" },
    openedAtMs: Date.now() - 6 * 60_000,
    control: {
      key,
      id: key,
      purpose: approval ? "tool_permission" : "elicitation_form",
      targetId: key,
      sessionId: `session-${key}`,
      audience: "user",
      placement: "dock",
      allowedActions: approval ? ["provider-yes", "provider-no"] : ["accept", "decline"],
      instructions: title,
      metadata: {},
      resolution: null,
      presentation: {
        kicker: key,
        title,
        kind: approval ? "permission" : kind === "sign-in" ? "sign-in" : "form",
        actionLabels: {
          "provider-yes": "Allow",
          "provider-no": "Reject",
          accept: kind === "sign-in" ? "I signed in" : "Accept",
          decline: "Decline",
        },
        actionTones: { "provider-yes": "primary", "provider-no": "danger" },
      },
      respond: vi.fn(async () => {}),
    },
    ...(approval ? { quickActions: { allow: "provider-yes", deny: "provider-no" } } : {}),
    ...options,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WaitingAgentToast", () => {
  it.each(["Allow", "Allow for session", "Decline"])("answers a generic permission directly: %s", async (label) => {
    const request = waiting("tool", "permission");
    const labels = { a: "Allow", s: "Allow for session", d: "Decline", cancel: "Cancel request" };
    const offer = {
      ...request,
      toastActions: ["a", "s", "d"],
      control: {
        ...request.control, purpose: "tool_permission" as const, allowedActions: Object.keys(labels),
        presentation: { ...request.control.presentation!, kind: "permission" as const, actionLabels: labels },
      },
    };
    const open = vi.fn();
    render(<WaitingAgentToast requests={[offer]} onOpenRequest={open} />);
    expect(screen.queryByText("Cancel request")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: label }));
    await waitFor(() => expect(request.control.respond).toHaveBeenCalledWith(
      Object.keys(labels).find(id => labels[id as keyof typeof labels] === label),
    ));
    expect(open).not.toHaveBeenCalled();
  });

  it("lists each request, starts with the newest, and switches by arrow or avatar", () => {
    const old = waiting("ray", "command", { openedAtMs: 1 });
    const middle = waiting("prism", "command", { openedAtMs: 2 });
    const newest = waiting("ray-second", "edit", {
      openedAtMs: 3,
      title: "Another request",
      agent: old.agent,
    });
    render(<WaitingAgentToast requests={[newest, old, middle]} onOpenRequest={vi.fn()} />);
    expect(screen.getByText("3/3")).toBeTruthy();
    const toast = screen.getByRole("status");
    expect(toast.querySelectorAll(".lens-waiting-switcher-ring > .lens-waiting-avatar")).toHaveLength(3);
    expect(within(toast).getByRole("button", { name: "ray · Another request" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(screen.getByText("2/3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("3/3")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "ray · Request ray" }));
    expect(screen.getByText("1/3")).toBeTruthy();
  });

  it("responds with the exact offered action and advances on settlement", async () => {
    const first = waiting("a", "command", { openedAtMs: 1 });
    const second = waiting("b", "edit", { openedAtMs: 2 });
    const onOpenRequest = vi.fn();
    const { rerender } = render(<WaitingAgentToast requests={[first, second]} onOpenRequest={onOpenRequest} />);
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    await waitFor(() => expect(first.control.respond).toHaveBeenCalledWith("provider-yes"));
    expect(second.control.respond).not.toHaveBeenCalled();
    rerender(<WaitingAgentToast requests={[second]} onOpenRequest={onOpenRequest} />);
    expect(screen.getByRole("button", { name: "b · Request b" }).getAttribute("aria-pressed")).toBe("true");
    rerender(<WaitingAgentToast requests={[]} onOpenRequest={onOpenRequest} />);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("hides only the toast and reopens for a new offer, including while other requests are pending", () => {
    const first = waiting("a", "command", { openedAtMs: 1 });
    const second = waiting("b", "command", { openedAtMs: 2 });
    const third = waiting("c", "command", { openedAtMs: 3 });
    const onOpenRequest = vi.fn();
    const view = (requests: readonly WaitingAgentRequest[]) => (
      <>
        <WaitingAgentToast requests={requests} onOpenRequest={onOpenRequest} />
        <WaitingAgentGroup requests={requests} />
      </>
    );
    const { rerender } = render(view([first, second]));
    fireEvent.click(screen.getByRole("button", { name: "Hide" }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(within(screen.getByRole("region", { name: "Agents waiting" })).getAllByRole("listitem")).toHaveLength(2);
    rerender(view([{ ...second }]));
    expect(screen.queryByRole("status")).toBeNull();
    expect(within(screen.getByRole("region", { name: "Agents waiting" })).getAllByRole("listitem")).toHaveLength(1);
    rerender(view([second, third]));
    expect(screen.getByRole("status")).toBeTruthy();
    expect(screen.getByRole("button", { name: "c · Request c" }).getAttribute("aria-pressed")).toBe("true");
  });

  it.each(["question", "form", "sign-in"] as const)("opens the exact Needs you row for %s", (kind) => {
    const request = waiting("a", kind);
    const onOpenRequest = vi.fn();
    render(<WaitingAgentToast requests={[request]} onOpenRequest={onOpenRequest} />);
    fireEvent.click(screen.getByRole("button", { name: "Answer" }));
    expect(onOpenRequest).toHaveBeenCalledWith(request.key);
    expect(request.control.respond).not.toHaveBeenCalled();
  });

  it("does not let a held Allow click answer the offer that replaces it", () => {
    const first = waiting("a", "command", { openedAtMs: 1 });
    const second = waiting("b", "command", { openedAtMs: 2 });
    const onOpenRequest = vi.fn();
    const { rerender } = render(<WaitingAgentToast requests={[first, second]} onOpenRequest={onOpenRequest} />);
    fireEvent.mouseDown(screen.getByRole("button", { name: "Allow once" }));
    rerender(<WaitingAgentToast requests={[first]} onOpenRequest={onOpenRequest} />);
    fireEvent.mouseUp(screen.getByRole("button", { name: "Allow once" }));
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    expect(first.control.respond).not.toHaveBeenCalled();
    expect(second.control.respond).not.toHaveBeenCalled();
  });

  it("does not let a held Answer or See it in Needs you click open a replacement offer", () => {
    const firstQ = waiting("a", "question", { openedAtMs: 1 });
    const secondQ = waiting("b", "question", { openedAtMs: 2 });
    const onOpenRequest = vi.fn();
    const { rerender } = render(<WaitingAgentToast requests={[firstQ, secondQ]} onOpenRequest={onOpenRequest} />);
    fireEvent.mouseDown(screen.getByRole("button", { name: "Answer" }));
    rerender(<WaitingAgentToast requests={[firstQ]} onOpenRequest={onOpenRequest} />);
    fireEvent.mouseUp(screen.getByRole("button", { name: "Answer" }));
    fireEvent.click(screen.getByRole("button", { name: "Answer" }));
    expect(onOpenRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Answer" }));
    expect(onOpenRequest).toHaveBeenCalledExactlyOnceWith(firstQ.key);

    onOpenRequest.mockClear();
    const firstCmd = waiting("c", "command", { openedAtMs: 3 });
    const secondCmd = waiting("d", "command", { openedAtMs: 4 });
    rerender(<WaitingAgentToast requests={[firstCmd, secondCmd]} onOpenRequest={onOpenRequest} />);
    fireEvent.mouseDown(screen.getByRole("button", { name: "See it in Needs you" }));
    rerender(<WaitingAgentToast requests={[firstCmd]} onOpenRequest={onOpenRequest} />);
    fireEvent.mouseUp(screen.getByRole("button", { name: "See it in Needs you" }));
    fireEvent.click(screen.getByRole("button", { name: "See it in Needs you" }));
    expect(onOpenRequest).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "See it in Needs you" }));
    expect(onOpenRequest).toHaveBeenCalledExactlyOnceWith(firstCmd.key);
  });
});

describe("WaitingAgentGroup", () => {
  it("marks the kind before the agent and harness, opens the focused row and uses real peek steps", () => {
    const request = waiting("alpha", "edit", {
      lastMessage: "I found the path.",
      steps: [{ kind: "tool", text: "Read notes.md" }, { kind: "agent", text: "I found the path." }],
      agent: { name: "alpha", harnessLabel: "Antigravity", parent: { name: "cora" } },
    });
    render(
      <>
        <WaitingAgentGroup requests={[request]} focusRequest={{ key: request.key }} />
        <NeedsYouGroupHeading kind="decisions" count={2} />
      </>,
    );
    expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Agents waiting1", "Decisions, reviews and tickets2"]);
    const row = screen.getByRole("button", { name: /Wants to edit a file.*Request ada/ });
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).toBe(row);
    expect(within(row).getByRole("img", { name: "Wants to edit a file" })).toHaveProperty("className", "lens-waiting-kind");
    expect(within(row).getAllByRole("img").map((mark) => mark.getAttribute("aria-label"))).toEqual([
      "Wants to edit a file", "cora", "alpha", "Antigravity",
    ]);
    expect(screen.getByText("I found the path.")).toHaveProperty("className", "lens-waiting-peek-last");
    expect(screen.queryByText("Read notes.md")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "What alpha was doing before asking" }));
    expect(screen.getByText("Read notes.md").closest("li")?.dataset.kind).toBe("tool");
  });

  it("submits a single question choice through the original responder", async () => {
    const request = waiting("alpha", "question");
    request.control.presentation!.formPrompt = {
      fields: [{
        id: "question_0",
        label: "What format?",
        type: "single",
        options: [{ label: "EPUB", value: "epub" }],
        otherField: { id: "question_0_other", label: "Other" },
      }],
    };
    render(<WaitingAgentGroup requests={[request]} focusRequest={{ key: request.key }} />);
    const writeIn = screen.getByPlaceholderText("Type your own answer...").closest(".lens-composer-auxbar-write-in");
    expect(writeIn?.querySelector("button[aria-label=Send]")).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "EPUB" }));
    await waitFor(() => expect(request.control.respond).toHaveBeenCalledWith("accept", { question_0: "epub" }));
  });

  it("pages multi-question cards one question per page, preserves keyboard focus and answers, and sends all answers on the last page", async () => {
    const request = waiting("alpha", "question", { title: "Release configuration" });
    request.control.presentation!.formPrompt = {
      fields: [
        {
          id: "question_0",
          label: "Target environment",
          description: "Where should this build deploy?",
          type: "single",
          options: [
            { label: "Staging", value: "staging", description: "Internal smoke environment" },
            { label: "Production", value: "production", description: "Live users" },
          ],
          otherField: { id: "question_0_other", label: "Target environment (Other)" },
        },
        {
          id: "question_1",
          label: "Checks to run",
          description: "Pick every gate to run before rollout.",
          type: "multi",
          options: [
            { label: "Smoke tests", value: "smoke" },
            { label: "Visual diff", value: "visual" },
          ],
          otherField: { id: "question_1_other", label: "Checks to run (Other)" },
        },
        {
          id: "question_2",
          label: "Rollout window",
          type: "single",
          options: [
            { label: "Now", value: "now" },
            { label: "Tonight", value: "tonight" },
          ],
          otherField: { id: "question_2_other", label: "Rollout window (Other)" },
        },
        {
          id: "question_3",
          label: "Release note",
          type: "text",
          required: true,
        },
      ],
    };

    render(<WaitingAgentGroup requests={[request]} focusRequest={{ key: request.key }} />);

    // Page 1/4: only Q1 is shown; Previous is disabled; Next is enabled; Send is absent.
    expect(screen.getByText("Target environment")).toBeTruthy();
    expect(screen.queryByText("Checks to run")).toBeNull();
    expect(screen.queryByText("Rollout window")).toBeNull();
    expect(screen.queryByText("Release note")).toBeNull();
    expect(screen.getByText("1/4")).toBeTruthy();
    const prevBtn = screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement;
    const nextBtn = screen.getByRole("button", { name: "Next" }) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

    // Picking a single-choice option on a multi-question card selects it without early submission.
    fireEvent.click(screen.getByRole("radio", { name: "Staging" }));
    expect(screen.getByRole("radio", { name: "Staging" }).getAttribute("aria-checked")).toBe("true");
    expect(request.control.respond).not.toHaveBeenCalled();

    // Advance to page 2/4: Next stays mounted and keeps keyboard focus.
    nextBtn.focus();
    fireEvent.click(nextBtn);
    expect(screen.getByText("2/4")).toBeTruthy();
    expect(screen.getByText("Checks to run")).toBeTruthy();
    expect(screen.queryByText("Target environment")).toBeNull();
    expect(prevBtn.disabled).toBe(false);
    expect(nextBtn.isConnected).toBe(true);
    expect(document.activeElement).toBe(nextBtn);
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();

    fireEvent.click(screen.getByRole("checkbox", { name: "Smoke tests" }));
    const checksOther = screen.getByLabelText("Checks to run (Other)") as HTMLInputElement;
    fireEvent.change(checksOther, { target: { value: "Canary check" } });

    // Page backward to 1/4: Previous hits start boundary and shifts focus cleanly to Next.
    prevBtn.focus();
    fireEvent.click(prevBtn);
    expect(screen.getByText("1/4")).toBeTruthy();
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(nextBtn);
    expect(screen.getByRole("radio", { name: "Staging" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.click(nextBtn);
    expect(screen.getByText("2/4")).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: "Smoke tests" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByLabelText("Checks to run (Other)") as HTMLInputElement).value).toBe("Canary check");

    // Pressing Enter in a non-last page input advances to 3/4 and moves focus into the new question page.
    const checksOtherAgain = screen.getByLabelText("Checks to run (Other)") as HTMLInputElement;
    checksOtherAgain.focus();
    fireEvent.keyDown(checksOtherAgain, { key: "Enter" });
    expect(screen.getByText("3/4")).toBeTruthy();
    expect(screen.getByText("Rollout window")).toBeTruthy();
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Now" }));
    expect(request.control.respond).not.toHaveBeenCalled();

    // Answer Q3 with custom Other text and advance to page 4/4 via Next:
    // Next stays mounted (disabled) and focus shifts cleanly to enabled Previous.
    fireEvent.change(screen.getByLabelText("Rollout window (Other)"), { target: { value: "After QA sign-off" } });
    nextBtn.focus();
    fireEvent.click(nextBtn);

    expect(screen.getByText("4/4")).toBeTruthy();
    expect(screen.getByText("Release note")).toBeTruthy();
    expect(nextBtn.isConnected).toBe(true);
    expect(nextBtn.disabled).toBe(true);
    expect(prevBtn.disabled).toBe(false);
    expect(document.activeElement).toBe(prevBtn);
    const sendButton = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Release note"), { target: { value: "Ship paged cards" } });
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);

    await waitFor(() =>
      expect(request.control.respond).toHaveBeenCalledWith("accept", {
        question_0: "staging",
        question_1: ["smoke"],
        question_1_other: "Canary check",
        question_2_other: "After QA sign-off",
        question_3: "Ship paged cards",
      }),
    );
  });

  it("keeps multi-field MCP forms unpaged with Submit visible immediately", () => {
    const request = waiting("alpha", "form", { title: "Server settings" });
    request.control.presentation!.formPrompt = {
      fields: [
        { id: "host", label: "Host", type: "text", required: true },
        { id: "port", label: "Port", type: "number", required: true },
      ],
    };
    render(<WaitingAgentGroup requests={[request]} focusRequest={{ key: request.key }} />);
    expect(screen.getByLabelText("Host")).toBeTruthy();
    expect(screen.getByLabelText("Port")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    expect(screen.getByRole("button", { name: "Submit" })).toBeTruthy();
  });

  it("discloses recorded context even when there is no agent message", () => {
    const request = waiting("alpha", "command", { steps: [{ kind: "tool", text: "Read notes.md" }] });
    render(<WaitingAgentToast requests={[request]} onOpenRequest={vi.fn()} />);
    expect(screen.getByText("Context")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "What alpha was doing before asking" }));
    expect(screen.getByText("Read notes.md")).toBeTruthy();
  });

  it("opens a valid sign-in URL before offering confirmation", async () => {
    const openExternal = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("lensElectron", { openExternal });
    const request = waiting("alpha", "sign-in");
    request.control.presentation!.signInUrl = "https://example.com/sign-in";
    render(<WaitingAgentGroup requests={[request]} focusRequest={{ key: request.key }} />);
    expect(screen.queryByRole("button", { name: "I signed in" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open sign-in" }));
    expect(await screen.findByText("opened in your browser")).toBeTruthy();
    expect(openExternal).toHaveBeenCalledWith("https://example.com/sign-in");
    fireEvent.click(screen.getByRole("button", { name: "I signed in" }));
    await waitFor(() => expect(request.control.respond).toHaveBeenCalledWith("accept"));
  });

  it("keeps Decline available when an unsafe sign-in URL cannot be opened", async () => {
    const request = waiting("alpha", "sign-in");
    request.control.presentation!.signInUrl = "javascript:alert(1)";
    render(<WaitingAgentGroup requests={[request]} focusRequest={{ key: request.key }} />);
    expect(screen.queryByRole("button", { name: "Open sign-in" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(request.control.respond).toHaveBeenCalledWith("decline"));
  });
});

describe("phone request banner", () => {
  afterEach(() => {
    document.documentElement.removeAttribute("data-lens-mobile");
    document.documentElement.removeAttribute("data-lens-phone");
  });

  it("keeps an expanded request targeted across arrivals and collapses on settlement", async () => {
    document.documentElement.setAttribute("data-lens-mobile", "");
    document.documentElement.setAttribute("data-lens-phone", "");
    const a = waiting("alpha");
    const b = waiting("beacon", "command", { openedAtMs: Date.now() });
    const view = (requests: WaitingAgentRequest[]) =>
      <WaitingAgentToast requests={requests} onOpenRequest={vi.fn()} />;
    const { rerender } = render(view([a]));
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Review ada/ }));
    rerender(view([a, b]));
    fireEvent.click(screen.getByRole("button", { name: "Allow once" }));
    await waitFor(() => expect(a.control.respond).toHaveBeenCalledWith("provider-yes"));
    expect(b.control.respond).not.toHaveBeenCalled();
    rerender(view([b]));
    expect(screen.getByRole("button", { name: /Review bea/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
  });

  it("minimizes a question without responding or navigating", () => {
    document.documentElement.setAttribute("data-lens-mobile", "");
    document.documentElement.setAttribute("data-lens-phone", "");
    const request = waiting("alpha", "question");
    const open = vi.fn();
    render(<WaitingAgentToast requests={[request]} onOpenRequest={open} />);
    fireEvent.click(screen.getByRole("button", { name: /Review ada/ }));
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    expect(screen.getByRole("button", { name: /Review ada/ })).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
    expect(request.control.respond).not.toHaveBeenCalled();
  });
});

it("retains a phone answer across minimizing and replies through the original form", async () => {
  document.documentElement.setAttribute("data-lens-mobile", "");
  document.documentElement.setAttribute("data-lens-phone", "");
  try {
    const request = waiting("alpha", "question");
    request.control.presentation!.formPrompt = {
      fields: [{ id: "format", type: "single", label: "Which format?",
        options: [{ label: "EPUB", value: "epub" }],
        otherField: { id: "other", label: "Other" } }],
    };
    render(<WaitingAgentToast requests={[request]} onOpenRequest={vi.fn()} />);
    const expand = () => fireEvent.click(screen.getByRole("button", { name: /Review ada/ }));
    expand();
    const field = () => screen.getByPlaceholderText("Type your own answer...");
    fireEvent.change(field(), { target: { value: "HTML" } });
    fireEvent.click(screen.getByRole("button", { name: "Minimize" }));
    expand();
    expect((field() as HTMLInputElement).value).toBe("HTML");
    fireEvent.click(screen.getByRole("radio", { name: "EPUB" }));
    await waitFor(() => expect(request.control.respond).toHaveBeenCalledWith("accept", { format: "epub" }));
  } finally {
    document.documentElement.removeAttribute("data-lens-mobile");
    document.documentElement.removeAttribute("data-lens-phone");
  }
});
