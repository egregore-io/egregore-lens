// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddressBar } from "./AddressBar";

const validateAbsolutePath = (value: string) => value.startsWith("/");

describe("AddressBar actions", () => {
  const writeText = vi.fn(async () => undefined);

  beforeEach(() => {
    writeText.mockClear();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
  });

  afterEach(() => cleanup());

  it("copies and externally opens the current validated draft", async () => {
    const onOpenDefault = vi.fn(async () => undefined);
    render(
      <AddressBar
        ariaLabel="File path"
        copiedLabel="File path copied"
        copyLabel="Copy file path"
        errorMessage="Enter an absolute path."
        initialValue="/repo/first.md"
        onOpenDefault={onOpenDefault}
        onSubmit={vi.fn()}
        openDefaultLabel="Open file in default application"
        placeholder="File path"
        submitLabel="Open file path"
        validate={validateAbsolutePath}
      />,
    );

    fireEvent.change(screen.getByRole("textbox", { name: "File path" }), {
      target: { value: "/repo/second.md" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Copy file path" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("/repo/second.md"));
    expect(screen.getByRole("button", { name: "File path copied" })).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Open file in default application" }),
    );
    await waitFor(() =>
      expect(onOpenDefault).toHaveBeenCalledWith("/repo/second.md"),
    );
  });

  it("keeps invalid path action failures inline", () => {
    const onOpenDefault = vi.fn(async () => undefined);
    render(
      <AddressBar
        ariaLabel="File path"
        copyLabel="Copy file path"
        errorMessage="Enter an absolute path."
        initialValue="relative.md"
        onOpenDefault={onOpenDefault}
        onSubmit={vi.fn()}
        placeholder="File path"
        submitLabel="Open file path"
        validate={validateAbsolutePath}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy file path" }));
    fireEvent.click(screen.getByRole("button", { name: "Open in default application" }));

    expect(screen.getByText("Enter an absolute path.")).toBeTruthy();
    expect(writeText).not.toHaveBeenCalled();
    expect(onOpenDefault).not.toHaveBeenCalled();
  });

  it("announces validation errors, clears them on edit, and reverts the draft on Escape without blocking parent Escape handlers", () => {
    const parentEscape = vi.fn();
    render(
      <div
        onKeyDown={(event) => {
          if (event.key === "Escape" && !event.defaultPrevented) {
            parentEscape();
          }
        }}
      >
        <AddressBar
          ariaLabel="File path"
          errorMessage="Enter an absolute path."
          initialValue="/repo/first.md"
          onSubmit={vi.fn()}
          placeholder="File path"
          submitLabel="Open file path"
          validate={validateAbsolutePath}
        />
      </div>,
    );

    const input = screen.getByRole("textbox", { name: "File path" }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "relative.md" } });
    fireEvent.submit(input.closest("form")!);

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("Enter an absolute path.");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(alert.id);

    fireEvent.change(input, { target: { value: "/repo/edited.md" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("/repo/first.md");
    expect(parentEscape).toHaveBeenCalledTimes(1);

    fireEvent.change(input, { target: { value: "bad.md" } });
    fireEvent.submit(input.closest("form")!);
    expect(screen.getByRole("alert")).toBeTruthy();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("/repo/first.md");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(parentEscape).toHaveBeenCalledTimes(2);
  });
});
