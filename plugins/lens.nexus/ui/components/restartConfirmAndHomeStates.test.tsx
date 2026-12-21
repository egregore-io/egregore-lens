// @vitest-environment jsdom
// batch 2: restart confirmation and the Nexus home states.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NexusMember } from "../model";
import { useRestartConfirm, RestartAgentSheet } from "./RestartAgentSheet";
import { homeState, OfflineHome, ReadOnlyHome } from "./HomeStates";

// useRestartConfirm mounts each sheet in its own root on document.body, outside
// Testing Library's tracking; clear them so one test's open sheet never leaks into the next.
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

const restartTarget: NexusMember = {
  agentId: "a_designer",
  name: "Designer",
  sessionId: "s_designer",
  agent: "codex",
  role: null,
  presence: "online",
  currentWork: null,
};

function RestartHarness({
  restart,
  review,
}: {
  restart: (m: NexusMember) => Promise<unknown>;
  review: (m: NexusMember) => void;
}) {
  const confirm = useRestartConfirm(restart, review);
  return (
    <>
      <button type="button" onClick={() => confirm.request(restartTarget)}>
        Restart agent
      </button>
    </>
  );
}

describe("restart-agent confirmation sheet", () => {
  it("asks first, with the v5 title, copy and three options", () => {
    const restart = vi.fn(async () => undefined);
    render(<RestartHarness restart={restart} review={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart agent" }));
    const sheet = screen.getByRole("dialog", { name: /Restart Designer\?/ });
    expect(sheet.textContent).toContain(
      "The agent restarts and continues the same session. It keeps its identity.",
    );
    const options = within(sheet).getAllByRole("button").map((b) => b.textContent?.trim());
    expect(options).toEqual(
      expect.arrayContaining(["Review active session", "Restart now", "Cancel"]),
    );
    expect(restart).not.toHaveBeenCalled();
  });

  it("Restart now restarts the exact member and closes", async () => {
    const restart = vi.fn(async () => undefined);
    render(<RestartHarness restart={restart} review={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Restart now" }));
    await waitFor(() => expect(restart).toHaveBeenCalledWith(restartTarget));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("keeps the sheet open with the error when Nexus rejects the restart", async () => {
    const restart = vi.fn(async () => {
      throw new Error("Operator lifecycle authority required");
    });
    render(<RestartHarness restart={restart} review={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Restart now" }));
    expect((await screen.findByRole("alert")).textContent).toContain(
      "Operator lifecycle authority required",
    );
    expect(screen.getByRole("dialog", { name: /Restart Designer\?/ })).toBeTruthy();
  });

  it("Review active session opens the member's session without restarting; Cancel does nothing", async () => {
    const restart = vi.fn(async () => undefined);
    const review = vi.fn();
    render(<RestartHarness restart={restart} review={review} />);
    fireEvent.click(screen.getByRole("button", { name: "Restart agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Review active session" }));
    expect(review).toHaveBeenCalledWith(restartTarget);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Restart agent" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(restart).not.toHaveBeenCalled();
  });

  it("the sheet alone disables its rows while the restart runs", async () => {
    let finish!: () => void;
    const onRestart = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    render(
      <RestartAgentSheet name="Designer" onReview={vi.fn()} onRestart={onRestart} onClose={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Restart now" }));
    expect(
      (screen.getByRole("button", { name: "Restarting…" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    finish();
  });
});

describe("Nexus home states (v5 offline, read-only, empty)", () => {
  const base = {
    offline: false,
    connected: true,
    writeAuthenticated: true,
    keepReading: false,
    agents: 2,
    channels: 1,
    loading: false,
  };
  it("chooses offline, then read-only, then first conversation, else the dashboard", () => {
    expect(homeState({ ...base, offline: true, connected: false })).toBe("offline");
    expect(homeState({ ...base, writeAuthenticated: false })).toBe("read-only");
    expect(homeState({ ...base, writeAuthenticated: false, keepReading: true })).toBeNull();
    expect(homeState({ ...base, agents: 0, channels: 0 })).toBe("empty");
    expect(homeState({ ...base, agents: 0, channels: 0, loading: true })).toBeNull();
    expect(homeState({ ...base, connected: false })).toBeNull();
    expect(homeState(base)).toBeNull();
  });

  it("offline page has the v5 copy and each option acts", async () => {
    const check = vi.fn();
    const saved = vi.fn();
    let done!: () => void;
    const retry = vi.fn(() => new Promise<void>((resolve) => (done = resolve)));
    render(<OfflineHome onCheckConnection={check} onSavedMessages={saved} onTryAgain={retry} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Nexus is offline");
    expect(screen.getByText(/New messages will wait for a connection/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    fireEvent.click(screen.getByRole("button", { name: "Open saved messages" }));
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(check).toHaveBeenCalledTimes(1);
    expect(saved).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledTimes(1);
    expect(
      (screen.getByRole("button", { name: "Trying again…" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    done();
    expect(await screen.findByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("read-only page offers Sign in and Keep reading", () => {
    const signIn = vi.fn();
    const keep = vi.fn();
    render(<ReadOnlyHome onSignIn={signIn} onKeepReading={keep} />);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Sign in to send messages");
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    fireEvent.click(screen.getByRole("button", { name: "Keep reading" }));
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(keep).toHaveBeenCalledTimes(1);
  });
});
