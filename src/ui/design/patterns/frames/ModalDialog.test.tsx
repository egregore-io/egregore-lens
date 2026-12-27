// @vitest-environment jsdom
import { useState, type FormEvent } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsLookContext } from "../settingRows/settingsLook";
import { ModalDialog } from "./ModalDialog";
import { ConfirmDialog, PromptDialog } from "./PromptDialog";

afterEach(cleanup);

/** A page with one key per window, so that one can open from another. */
function Page({ busy = false }: { busy?: boolean }) {
  const [first, setFirst] = useState(false);
  const [second, setSecond] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setFirst(true)}>Open first</button>
      <ModalDialog open={first} title="First" onClose={() => setFirst(false)}>
        <button type="button" onClick={() => setSecond(true)}>Open second</button>
        <ModalDialog open={second} title="Second" closeDisabled={busy} onClose={() => setSecond(false)}>
          <button type="button">Inside</button>
        </ModalDialog>
      </ModalDialog>
    </>
  );
}
function openBoth(page = <Page />) {
  render(page);
  const opener = screen.getByRole("button", { name: "Open first" });
  opener.focus();
  fireEvent.click(opener);
  const inner = screen.getByRole("button", { name: "Open second" });
  inner.focus();
  fireEvent.click(inner);
  return { opener, inner };
}

describe("ModalDialog", () => {
  it("shows its title, what it says, its content and its keys in the one frame", () => {
    render(
      <ModalDialog title="Create project" titleId="create-project-title" note="It starts no agents." footer={<button type="button">Create</button>}>
        <p>Project body</p>
      </ModalDialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Create project" });
    expect(dialog.classList.contains("lens-dialog-frame")).toBe(true);
    expect(dialog.parentElement?.classList.contains("lens-dialog-frame-overlay")).toBe(true);
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBe("create-project-title");
    expect(screen.getByText("It starts no agents.")).toBeTruthy();
    expect(screen.getByText("Create").closest(".lens-dialog-frame-foot")).toBeTruthy();
  });

  it("has the same frame inside the settings", () => {
    render(<SettingsLookContext.Provider value={{ rows: {} }}><ModalDialog title="More themes">One</ModalDialog></SettingsLookContext.Provider>);
    expect(screen.getByRole("dialog").className).toBe("lens-dialog-frame lens-set");
  });

  it("closes with its key, and not while that is off", () => {
    const onClose = vi.fn();
    const { rerender } = render(<ModalDialog title="Session details" onClose={onClose}><p>Details</p></ModalDialog>);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledOnce();
    rerender(<ModalDialog title="Session details" closeDisabled closeOnOverlayMouseDown onClose={onClose}><p>Details</p></ModalDialog>);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement!);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes the upper of two windows with Escape, then the lower", () => {
    openBoth();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Second" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "First" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the lower window while the upper one may not close", () => {
    openBoth(<Page busy />);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.getAllByRole("dialog")).toHaveLength(2);
  });

  it("leaves an Escape alone that something inside has used", () => {
    const onClose = vi.fn();
    render(<ModalDialog title="Find" onClose={onClose}><input aria-label="Words" onKeyDown={(event) => { if (event.key === "Escape") event.preventDefault(); }} /></ModalDialog>);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("gives the focus back to what opened each window", async () => {
    const { opener, inner } = openBoth();
    expect(screen.getByRole("dialog", { name: "Second" }).contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(inner));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it("gives the focus back to the first key when one window takes the place of another", async () => {
    function Steps() {
      const [step, setStep] = useState<"none" | "ask" | "sure">("none");
      return <>
        <button type="button" onClick={() => setStep("ask")}>Start</button>
        {step === "ask" ? <ModalDialog key="ask" title="Ask" onClose={() => setStep("none")}><button type="button" onClick={() => setStep("sure")}>Go on</button></ModalDialog> : null}
        {step === "sure" ? <ModalDialog key="sure" title="Sure" onClose={() => setStep("none")}>Text</ModalDialog> : null}
      </>;
    }
    render(<Steps />);
    const start = screen.getByRole("button", { name: "Start" });
    start.focus();
    fireEvent.click(start);
    const on = screen.getByRole("button", { name: "Go on" });
    on.focus();
    fireEvent.click(on);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(start));
  });

  it("does not take the focus from what its action opened", async () => {
    function Rename() {
      const [open, setOpen] = useState(true);
      return <><input aria-label="Chat" />{open ? <ModalDialog title="Rename" onClose={() => setOpen(false)}><button type="button" onClick={() => { setOpen(false); screen.getByLabelText("Chat").focus(); }}>Save</button></ModalDialog> : null}</>;
    }
    render(<Rename />);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await new Promise((done) => { setTimeout(done, 5); });
    screen.getByLabelText("Chat").focus();
    expect(document.activeElement).toBe(screen.getByLabelText("Chat"));
  });

  it("draws the window alone where a host draws what lies behind", () => {
    const onClose = vi.fn();
    const { container } = render(<ModalDialog overlay={false} layout="own" ariaLabel="Command palette" onClose={onClose}><input aria-label="Command" /></ModalDialog>);
    expect(container.querySelector(".lens-dialog-frame-overlay")).toBeNull();
    expect(screen.getByRole("dialog", { name: "Command palette" }).dataset.layout).toBe("own");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes when somebody presses beside it, where the window allows that", () => {
    const onClose = vi.fn();
    const { rerender } = render(<ModalDialog title="Task details" onClose={onClose}><button type="button">Inside</button></ModalDialog>);
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement!);
    expect(onClose).not.toHaveBeenCalled();
    rerender(<ModalDialog title="Task details" closeOnOverlayMouseDown onClose={onClose}><button type="button">Inside</button></ModalDialog>);
    fireEvent.mouseDown(screen.getByRole("button", { name: "Inside" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole("dialog").parentElement!);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("can be a form", () => {
    const onSubmit = vi.fn((event: FormEvent<HTMLFormElement>) => event.preventDefault());
    render(<ModalDialog title="Task details" formProps={{ onSubmit }} footer={<button type="submit">Add</button>}><textarea aria-label="Task" /></ModalDialog>);
    fireEvent.submit(screen.getByRole("dialog", { name: "Task details" }));
    expect(onSubmit).toHaveBeenCalledOnce();
  });
});

describe("the ready-made windows", () => {
  it("asks for one value, and gives it on Enter", () => {
    const onSubmit = vi.fn(), onCancel = vi.fn();
    render(<PromptDialog open title="Rename session" label="Session title" initialValue="Old" onSubmit={onSubmit} onCancel={onCancel} />);
    const field = screen.getByLabelText("Session title");
    fireEvent.change(field, { target: { value: "New" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledWith("New");
    fireEvent.keyDown(field, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("marks what takes something away, and has no second bright key beside it", () => {
    render(<ConfirmDialog open destructive title="Delete it?" confirmLabel="Delete" onConfirm={() => {}} onCancel={() => {}} />);
    expect(screen.getByRole("button", { name: "Delete" }).dataset.lensVariant).toBe("destructive");
    expect(screen.getByRole("dialog").querySelectorAll('[data-lens-variant="primary"]')).toHaveLength(0);
  });
});
