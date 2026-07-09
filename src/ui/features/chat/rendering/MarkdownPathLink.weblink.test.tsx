// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownPathLink } from "./MarkdownPathLink";

const { requestPaneActivationMock, requestBrowserUrlOpenMock } = vi.hoisted(
  () => ({
    requestPaneActivationMock: vi.fn(),
    requestBrowserUrlOpenMock: vi.fn(),
  }),
);

vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: requestPaneActivationMock,
}));

vi.mock("@/stores/workbench/browser", () => ({
  requestBrowserUrlOpen: requestBrowserUrlOpenMock,
}));

vi.mock("@/runtime/implementations/tauriCommands", () => ({
  openExternalEditor: vi.fn(),
}));

describe("MarkdownPathLink web links (Operator: in-app by default, files-style affordance)", () => {
  beforeEach(() => {
    requestPaneActivationMock.mockReset();
    requestBrowserUrlOpenMock.mockReset();
  });
  afterEach(cleanup);

  it("default click opens the URL in the in-app browser, not the OS browser", () => {
    render(
      <MarkdownPathLink href="https://example.com/docs">
        docs link
      </MarkdownPathLink>,
    );
    fireEvent.click(screen.getByText("docs link"));
    expect(requestPaneActivationMock).toHaveBeenCalledWith("browser");
    expect(requestBrowserUrlOpenMock).toHaveBeenCalledWith(
      "https://example.com/docs",
    );
  });

  it("non-http(s) links stay plain anchors", () => {
    const { container } = render(
      <MarkdownPathLink href="mailto:owner@example.com">mail</MarkdownPathLink>,
    );
    fireEvent.click(screen.getByText("mail"));
    expect(requestBrowserUrlOpenMock).not.toHaveBeenCalled();
    expect(container.querySelector("a")).toBeTruthy();
  });
});
