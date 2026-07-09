// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatCodeBlock } from "./ChatCodeBlock";
import { ChatMarkdownTable } from "./ChatMarkdownTable";

const toastMock = vi.fn();
vi.mock("@/stores/toasts", () => ({
  toast: (...args: unknown[]) => toastMock(...args),
}));

const CODE = 'const a = "x";\n// two\nconst b = 3;';

describe("ChatCodeBlock (wire dcCodeBlock affordances)", () => {
  beforeEach(() => {
    toastMock.mockReset();
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });
  afterEach(cleanup);

  it("renders a numbered gutter for every line", () => {
    const { container } = render(
      <ChatCodeBlock className="language-ts">{CODE}</ChatCodeBlock>,
    );
    const linenos = container.querySelectorAll(".lens-chat-code-lineno");
    expect(linenos.length).toBe(3);
    expect([...linenos].map((n) => n.textContent)).toEqual(["1", "2", "3"]);
  });

  it("numbers plain blocks with no highlighter too", () => {
    const { container } = render(
      <ChatCodeBlock data-block="true">{"one\ntwo"}</ChatCodeBlock>,
    );
    expect(container.querySelectorAll(".lens-chat-code-lineno").length).toBe(2);
  });

  it("shows the accent dot in the header", () => {
    const { container } = render(
      <ChatCodeBlock className="language-ts">{CODE}</ChatCodeBlock>,
    );
    expect(container.querySelector(".lens-chat-code__dot")).toBeTruthy();
  });

  it("copies the raw code (no line numbers) via the header chip", async () => {
    render(<ChatCodeBlock className="language-ts">{CODE}</ChatCodeBlock>);
    fireEvent.click(screen.getByRole("button", { name: /copy/i }));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(CODE);
    });
    expect(screen.getByRole("button", { name: /copied/i })).toBeTruthy();
  });

  it("keeps inline code (no block, no language) unwrapped", () => {
    const { container } = render(<ChatCodeBlock>{"x"}</ChatCodeBlock>);
    expect(container.querySelector(".lens-chat-code")).toBeNull();
    expect(container.querySelector("code")).toBeTruthy();
  });
});

describe("ChatMarkdownTable (copyable transcript tables)", () => {
  beforeEach(() => {
    toastMock.mockReset();
    vi.stubGlobal("navigator", {
      clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });
  afterEach(cleanup);

  it("serializes the rendered table back to markdown on copy", async () => {
    render(
      <ChatMarkdownTable>
        <thead>
          <tr>
            <th>Name</th>
            <th>Count</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>alpha</td>
            <td>1</td>
          </tr>
          <tr>
            <td>beta</td>
            <td>2</td>
          </tr>
        </tbody>
      </ChatMarkdownTable>,
    );
    fireEvent.click(screen.getByRole("button", { name: /copy/i }));
    await waitFor(() => {
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith(
        "| Name | Count |\n| --- | --- |\n| alpha | 1 |\n| beta | 2 |",
      );
    });
  });
});
