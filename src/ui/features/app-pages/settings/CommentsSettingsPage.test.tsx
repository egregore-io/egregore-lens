// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_REPLY_COMMAND, DEFAULT_REPLY_LINE } from "@/threads/commentMessage";
import { resetReplyInstruction } from "@/threads/replyInstructionSettings";
import { SettingsLookContext } from "@/ui/design/patterns/settingRows/settingsLook";
import { CommentsSettingsPage } from "./CommentsSettingsPage";

afterEach(() => {
  resetReplyInstruction();
  cleanup();
});

describe("CommentsSettingsPage", () => {
  it("lets the user edit the reply command and instruction, warns when broken, and resets to standard", () => {
    render(<CommentsSettingsPage />);
    const commandInput = screen.getByLabelText("Reply command or tool") as HTMLInputElement;
    const lineInput = screen.getByLabelText("Reply instruction line") as HTMLTextAreaElement;
    const resetBtn = screen.getByRole("button", { name: "Reset to standard" }) as HTMLButtonElement;

    expect(commandInput.value).toBe(DEFAULT_REPLY_COMMAND);
    expect(lineInput.value).toBe(DEFAULT_REPLY_LINE);
    expect(resetBtn.disabled).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();

    // Edit command -> preview updates immediately, reset becomes enabled.
    fireEvent.change(commandInput, { target: { value: "my-reply-tool" } });
    expect(screen.getByTestId("reply-instruction-preview").textContent).toContain("my-reply-tool TH-8:001");
    expect(resetBtn.disabled).toBe(false);

    // Break the instruction by removing {address} -> warning alert appears and preview falls back to standard.
    fireEvent.change(lineInput, { target: { value: "Just reply however you like" } });
    expect(screen.getByRole("alert").textContent).toContain("{address}");
    expect(screen.getByRole("alert").textContent).toContain("standard line is used until this is fixed");
    expect(screen.getByTestId("reply-instruction-preview").textContent).toContain("lens thread reply TH-8:001");

    // Reset to standard -> restores defaults and clears warning.
    fireEvent.click(resetBtn);
    expect(commandInput.value).toBe(DEFAULT_REPLY_COMMAND);
    expect(lineInput.value).toBe(DEFAULT_REPLY_LINE);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(resetBtn.disabled).toBe(true);
  });

  it("puts the long instruction and its preview under their words, so the words are never squeezed", () => {
    const { container } = render(<SettingsLookContext.Provider value={{ rows: {} }}><CommentsSettingsPage /></SettingsLookContext.Provider>);
    const rowOf = (element: Element) => element.closest(".lens-row") as HTMLElement;
    expect(rowOf(screen.getByLabelText("Reply instruction line")).dataset.wide).toBe("true");
    expect(rowOf(screen.getByTestId("reply-instruction-preview")).dataset.wide).toBe("true");
    expect(rowOf(screen.getByLabelText("Reply command or tool")).dataset.wide).toBeUndefined();
    expect(container.querySelectorAll(".lens-row")).toHaveLength(4);
  });
});
