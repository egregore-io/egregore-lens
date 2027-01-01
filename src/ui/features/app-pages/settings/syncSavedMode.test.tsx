// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  buildFeatures: { egregoreChatEnabled: false, paneSplittingEnabled: true },
  board: {
    getSyncConfig: vi.fn(),
    setSyncConfig: vi.fn(),
  },
}));

vi.mock("@/lib/buildFeatures", () => fixture.buildFeatures);
vi.mock("@/ui/extensions/host", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/ui/extensions/host")>()),
  currentActionItemsDoor: () => fixture.board,
  currentActionItemsVisit: () => 1,
  captureBoardIntent: () => 1,
  boardIntentCurrent: () => true,
  dispatchBoardGesture: (_intent: unknown, write: () => Promise<unknown>) => write(),
}));

import { ActionBoardSettings } from "@/ui/extensions/action-board/settings/ActionBoardSettings";
import { ProjectSync } from "@/ui/extensions/projects-dashboard/ProjectPolicies";

const saved = () => ({
  ok: true,
  mode: "egregore_sync",
  conflictsCount: 0,
  lastSyncMs: null,
  replicaStatus: null,
});

function checkBlankSelect(select: HTMLSelectElement) {
  expect(select.value).toBe("egregore_sync");
  const chosen = select.options[select.selectedIndex]!;
  expect(chosen.value).toBe("egregore_sync");
  expect(chosen.textContent).toBe("");
  expect(chosen.hidden).toBe(true);
  expect(chosen.disabled).toBe(true);
}

afterEach(() => {
  cleanup();
  fixture.buildFeatures.egregoreChatEnabled = false;
  vi.clearAllMocks();
});

describe("native sync select with a saved hidden mode", () => {
  it("ProjectSync shows blank, writes nothing on mount, and writes one explicit Local only", async () => {
    fixture.board.getSyncConfig.mockResolvedValue(saved());
    fixture.board.setSyncConfig.mockImplementation(async (_pluginId: string, mode: string) => ({
      ...saved(),
      mode,
    }));
    const { container } = render(<ProjectSync pluginId="lens.projects" name="Projects" />);
    const select = container.querySelector("select") as HTMLSelectElement;
    await waitFor(() => checkBlankSelect(select));
    expect(fixture.board.setSyncConfig).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: "local_only" } });
    await waitFor(() => expect(fixture.board.setSyncConfig).toHaveBeenCalledTimes(1));
    expect(fixture.board.setSyncConfig).toHaveBeenCalledWith("lens.projects", "local_only");
  });

  it("ActionBoardSettings sync select shows blank, writes nothing on mount, and writes one explicit Local only", async () => {
    fixture.board.getSyncConfig.mockResolvedValue(saved());
    fixture.board.setSyncConfig.mockImplementation(async (_pluginId: string, mode: string) => ({
      ...saved(),
      mode,
    }));
    render(<ActionBoardSettings section="sync" />);
    const select = (await screen.findByRole("combobox", {
      name: "Board sync mode",
    })) as HTMLSelectElement;
    await waitFor(() => checkBlankSelect(select));
    expect(fixture.board.setSyncConfig).not.toHaveBeenCalled();

    fireEvent.change(select, { target: { value: "local_only" } });
    await waitFor(() => expect(fixture.board.setSyncConfig).toHaveBeenCalledTimes(1));
    expect(fixture.board.setSyncConfig).toHaveBeenCalledWith("lens.action-board", "local_only");
  });
});
