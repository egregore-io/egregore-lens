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
});
