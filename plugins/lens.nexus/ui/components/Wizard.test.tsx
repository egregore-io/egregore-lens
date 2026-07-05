// @vitest-environment jsdom
// The first-boot wizard may lock the app while shown, but the user can ALWAYS
// exit — [x] and Escape both dismiss for the run (Owner, 2026-07-05).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Wizard } from "./Wizard";
import type { NexusUi } from "../runtime";

afterEach(() => {
  cleanup();
});

function stubUi(): NexusUi {
  return {
    suggestedIdentityName: () => null,
    completeFirstBoot: vi.fn(async () => null),
    store: {
      subscribe: () => () => {},
      getSnapshot: (() => {
        const snapshot = { members: [] };
        return () => snapshot;
      })(),
    },
  } as unknown as NexusUi;
}

describe("Wizard exit paths", () => {
  it("renders the [x] and dismisses on click", () => {
    const onDismiss = vi.fn();
    render(<Wizard ui={stubUi()} onDismiss={onDismiss} />);

    fireEvent.click(screen.getByRole("button", { name: "Dismiss sign-in" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("dismisses on Escape", () => {
    const onDismiss = vi.fn();
    render(<Wizard ui={stubUi()} onDismiss={onDismiss} />);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("shows no [x] when no dismiss handler is provided", () => {
    render(<Wizard ui={stubUi()} />);

    expect(screen.queryByRole("button", { name: "Dismiss sign-in" })).toBeNull();
  });
});
