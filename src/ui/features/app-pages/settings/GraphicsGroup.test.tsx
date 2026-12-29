// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { LensGraphicsStatus } from "@/types/electron";
import { GraphicsGroup } from "./GraphicsGroup";

const TWO_CARDS: LensGraphicsStatus["cards"] = [
  {
    id: "pci:0x10de:0x2d04:0000:01:00.0",
    label: "NVIDIA GeForce RTX 5060 Ti, 16 GB",
    shortName: "NVIDIA GeForce RTX 5060 Ti",
    integrated: false,
    vramBytes: 16311 * 1024 * 1024,
  },
  {
    id: "pci:0x1002:0x13c0:0000:10:00.0",
    label: "AMD Radeon, in the processor",
    shortName: "AMD Radeon",
    integrated: true,
    vramBytes: 536870912,
  },
];

afterEach(() => {
  cleanup();
  delete (window as { lensElectron?: unknown }).lensElectron;
});

describe("GraphicsGroup", () => {
  it("hides the Graphics group when only one card is present", async () => {
    const graphicsGetStatus = vi.fn(async (): Promise<LensGraphicsStatus> => ({
      supported: false,
      selectedCardId: "auto",
      appliedCardId: "auto",
      restartRequired: false,
      softwareRendering: false,
      activeCardName: "AMD Radeon",
      vramLabel: null,
      cards: [TWO_CARDS[1]],
      fallbackNotice: null,
    }));
    (window as { lensElectron?: unknown }).lensElectron = { graphicsGetStatus };

    const { container } = render(<GraphicsGroup />);
    await waitFor(() => expect(graphicsGetStatus).toHaveBeenCalled());
    expect(container.textContent).toBe("");
  });

  it("renders active card, true memory row only when readable, and restart prompt after choosing", async () => {
    let current: LensGraphicsStatus = {
      supported: true,
      selectedCardId: "auto",
      appliedCardId: "auto",
      restartRequired: false,
      softwareRendering: false,
      activeCardName: "NVIDIA GeForce RTX 5060 Ti",
      vramLabel: "240 MB of 16 GB",
      cards: TWO_CARDS,
      fallbackNotice: null,
    };
    const graphicsGetStatus = vi.fn(async () => current);
    const graphicsSetCard = vi.fn(async (id: string) => {
      current = { ...current, selectedCardId: id, restartRequired: id !== current.appliedCardId };
      return current;
    });
    const restartApp = vi.fn(async () => true);
    (window as { lensElectron?: unknown }).lensElectron = {
      graphicsGetStatus,
      graphicsSetCard,
      restartApp,
    };

    render(<GraphicsGroup />);

    expect(await screen.findByText("Graphics")).toBeTruthy();
    expect(screen.getByText("Graphics card")).toBeTruthy();
    expect(screen.getByText("Lens draws on NVIDIA GeForce RTX 5060 Ti now.")).toBeTruthy();
    expect(screen.getByText("Memory Lens uses there")).toBeTruthy();
    expect(screen.getByTestId("graphics-memory-value").textContent).toBe("240 MB of 16 GB");
    expect(screen.queryByTestId("graphics-restart-banner")).toBeNull();

    const trigger = screen.getByTestId("graphics-card-choice");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.click(await screen.findByText("NVIDIA GeForce RTX 5060 Ti, 16 GB"));

    await waitFor(() => expect(graphicsSetCard).toHaveBeenCalledWith(TWO_CARDS[0].id));
    expect(await screen.findByText("Used from the next start.")).toBeTruthy();
    fireEvent.click(screen.getByTestId("graphics-restart-lens"));
    expect(restartApp).toHaveBeenCalledTimes(1);
  });

  it("shows fallback sentence quietly and omits memory row when VRAM cannot be read", async () => {
    const graphicsGetStatus = vi.fn(async (): Promise<LensGraphicsStatus> => ({
      supported: true,
      selectedCardId: "auto",
      appliedCardId: "auto",
      restartRequired: false,
      softwareRendering: false,
      activeCardName: "AMD Radeon",
      vramLabel: null,
      cards: TWO_CARDS,
      fallbackNotice: {
        cardName: "NVIDIA GeForce RTX 5060 Ti",
        message: "Lens could not draw on NVIDIA GeForce RTX 5060 Ti, so it is back on Automatic.",
        reason: "software_compositing",
        shown: false,
      },
    }));
    (window as { lensElectron?: unknown }).lensElectron = { graphicsGetStatus };

    render(<GraphicsGroup />);
    expect(
      await screen.findByText(
        "Lens could not draw on NVIDIA GeForce RTX 5060 Ti, so it is back on Automatic.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Memory Lens uses there")).toBeNull();
  });

  it("offers Close Lens instead of Restart Lens when self-restart is unsafe (e.g. systemd service)", async () => {
    const quitApp = vi.fn(async () => true);
    const restartApp = vi.fn(async () => true);
    const graphicsGetStatus = vi.fn(async (): Promise<LensGraphicsStatus> => ({
      supported: true,
      canSelfRestart: false,
      selectedCardId: TWO_CARDS[0].id,
      appliedCardId: "auto",
      restartRequired: true,
      softwareRendering: false,
      activeCardName: "AMD Radeon",
      vramLabel: null,
      cards: TWO_CARDS,
      fallbackNotice: null,
    }));
    (window as { lensElectron?: unknown }).lensElectron = {
      graphicsGetStatus,
      quitApp,
      restartApp,
    };

    render(<GraphicsGroup />);
    expect(await screen.findByText("Open it again to use the card.")).toBeTruthy();
    expect(screen.queryByText("Restart Lens")).toBeNull();
    fireEvent.click(screen.getByTestId("graphics-close-lens"));
    expect(quitApp).toHaveBeenCalledTimes(1);
    expect(restartApp).not.toHaveBeenCalled();
  });

  it("keeps prior selection and surfaces a save error instead of promising a restart on save failure", async () => {
    const initial: LensGraphicsStatus = {
      supported: true,
      selectedCardId: "auto",
      appliedCardId: "auto",
      restartRequired: false,
      softwareRendering: false,
      activeCardName: null,
      vramLabel: null,
      cards: TWO_CARDS,
      fallbackNotice: null,
    };
    const graphicsGetStatus = vi.fn(async () => initial);
    const graphicsSetCard = vi.fn(async () => ({
      ...initial,
      ok: false,
      error: "save_failed",
    }));
    (window as { lensElectron?: unknown }).lensElectron = {
      graphicsGetStatus,
      graphicsSetCard,
    };

    render(<GraphicsGroup />);
    expect(await screen.findByText("Graphics")).toBeTruthy();
    expect(screen.queryByText(/Lens draws on/i)).toBeNull();

    const trigger = screen.getByTestId("graphics-card-choice");
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.click(await screen.findByText("NVIDIA GeForce RTX 5060 Ti, 16 GB"));

    await waitFor(() => expect(graphicsSetCard).toHaveBeenCalledWith(TWO_CARDS[0].id));
    expect(await screen.findByTestId("graphics-save-error")).toBeTruthy();
    expect(screen.getByTestId("graphics-save-error").textContent).toBe(
      "Could not save the graphics card choice.",
    );
    expect(screen.queryByTestId("graphics-restart-banner")).toBeNull();
    expect(screen.queryByText("Used from the next start.")).toBeNull();
  });

  it("keeps fallback notice findable in Settings with one-press restore back to the card", async () => {
    const fallbackStatus: LensGraphicsStatus = {
      supported: true,
      selectedCardId: TWO_CARDS[1].id,
      appliedCardId: TWO_CARDS[1].id,
      restartRequired: false,
      softwareRendering: false,
      activeCardName: "AMD Radeon",
      vramLabel: null,
      cards: TWO_CARDS,
      fallbackNotice: {
        cardId: TWO_CARDS[0].id,
        cardName: "NVIDIA GeForce RTX 5060 Ti",
        message: "Lens could not draw on NVIDIA GeForce RTX 5060 Ti, so it switched to AMD Radeon for now.",
        reason: "startup_gpu_crash",
        forThisStartOnly: false,
        shown: true,
      },
    };
    const graphicsGetStatus = vi.fn(async () => fallbackStatus);
    const graphicsSetCard = vi.fn(async (id: string) => ({
      ...fallbackStatus,
      selectedCardId: id,
      restartRequired: true,
      fallbackNotice: null,
      ok: true,
    }));
    (window as { lensElectron?: unknown }).lensElectron = {
      graphicsGetStatus,
      graphicsSetCard,
    };

    render(<GraphicsGroup />);
    expect(
      await screen.findByText(
        "Lens could not draw on NVIDIA GeForce RTX 5060 Ti, so it switched to AMD Radeon for now.",
      ),
    ).toBeTruthy();
    const restoreBtn = screen.getByTestId("graphics-restore-card");
    expect(restoreBtn.textContent).toBe("Use NVIDIA GeForce RTX 5060 Ti again");
    fireEvent.click(restoreBtn);
    await waitFor(() => expect(graphicsSetCard).toHaveBeenCalledWith(TWO_CARDS[0].id));
    expect(await screen.findByTestId("graphics-restart-banner")).toBeTruthy();
  });

  it("shows a card_missing fallback notice even when only one card remains and no selector is shown", async () => {
    const graphicsGetStatus = vi.fn(async (): Promise<LensGraphicsStatus> => ({
      supported: false,
      selectedCardId: "auto",
      appliedCardId: "auto",
      restartRequired: false,
      softwareRendering: false,
      activeCardName: "AMD Radeon",
      vramLabel: null,
      cards: [TWO_CARDS[1]],
      fallbackNotice: {
        cardId: TWO_CARDS[0].id,
        cardName: "NVIDIA GeForce RTX 5060 Ti",
        message: "Lens could not draw on NVIDIA GeForce RTX 5060 Ti, so it is back on Automatic.",
        reason: "card_missing",
        forThisStartOnly: false,
        shown: false,
      },
    }));
    (window as { lensElectron?: unknown }).lensElectron = { graphicsGetStatus };

    render(<GraphicsGroup />);
    expect(await screen.findByText("Graphics")).toBeTruthy();
    expect(
      screen.getByText(
        "Lens could not draw on NVIDIA GeForce RTX 5060 Ti, so it is back on Automatic.",
      ),
    ).toBeTruthy();
    expect(screen.queryByTestId("graphics-card-choice")).toBeNull();
    expect(screen.queryByTestId("graphics-restore-card")).toBeNull();
  });
});
