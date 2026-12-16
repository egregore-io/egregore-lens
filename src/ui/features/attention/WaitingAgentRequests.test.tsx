// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WaitingAgentRequest } from "@/ports/attention";
import { NeedsYouGroupHeading, WaitingAgentGroup } from "./WaitingAgentRequests";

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

describe("WaitingAgentGroup", () => {
  it("marks the kind before the agent and harness, opens the row and uses real peek steps", () => {
    const request = waiting("alpha", "edit", {
      lastMessage: "I found the path.",
      steps: [{ kind: "tool", text: "Read notes.md" }, { kind: "agent", text: "I found the path." }],
      agent: { name: "alpha", harnessLabel: "Antigravity", parent: { name: "cora" } },
    });
    render(
      <>
        <WaitingAgentGroup requests={[request]} openKey={request.key} />
        <NeedsYouGroupHeading kind="decisions" count={2} />
      </>,
    );
    expect(screen.getAllByRole("heading").map((heading) => heading.textContent)).toEqual(["Agents waiting1", "Decisions, reviews and tickets2"]);
    const row = screen.getByRole("button", { name: /Wants to edit a file.*Request ada/ });
    expect(row.getAttribute("aria-expanded")).toBe("true");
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
    render(<WaitingAgentGroup requests={[request]} openKey={request.key} />);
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

    render(<WaitingAgentGroup requests={[request]} openKey={request.key} />);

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
    render(<WaitingAgentGroup requests={[request]} openKey={request.key} />);
    expect(screen.getByLabelText("Host")).toBeTruthy();
    expect(screen.getByLabelText("Port")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    expect(screen.getByRole("button", { name: "Submit" })).toBeTruthy();
  });

  it("discloses recorded context even when there is no agent message", () => {
    const request = waiting("alpha", "command", { steps: [{ kind: "tool", text: "Read notes.md" }] });
    render(<WaitingAgentGroup requests={[request]} openKey={request.key} />);
    expect(screen.getByText("Context")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "What alpha was doing before asking" }));
    expect(screen.getByText("Read notes.md")).toBeTruthy();
  });

  it("opens a valid sign-in URL before offering confirmation", async () => {
    const openExternal = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("lensElectron", { openExternal });
    const request = waiting("alpha", "sign-in");
    request.control.presentation!.signInUrl = "https://example.com/sign-in";
    render(<WaitingAgentGroup requests={[request]} openKey={request.key} />);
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
    render(<WaitingAgentGroup requests={[request]} openKey={request.key} />);
    expect(screen.queryByRole("button", { name: "Open sign-in" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    await waitFor(() => expect(request.control.respond).toHaveBeenCalledWith("decline"));
  });
});
