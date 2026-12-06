// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import { requestMockupOpen } from "@/stores/workbench/mockups";
import { MockupsSurface, mockupFolder, mockupName } from "./MockupsSurface";

vi.mock("./MockupReviewHost", () => ({
  MockupReviewHost: ({ path, name }: { path: string; name: string }) => (
    <div data-testid="mockup-review">{`${name} ${path}`}</div>
  ),
}));

const contract = { identity: { surfaceId: "surface-mockups" } } as unknown as PaneContributionRenderProps["contract"];

afterEach(cleanup);

async function openMockup(path: string, targetSurfaceId = "surface-mockups") {
  await act(async () => {
    requestMockupOpen(path, { ticketId: "T-1040", targetSurfaceId });
  });
}

describe("MockupsSurface (C47)", () => {
  it("waits for a mock-up, then reviews it", async () => {
    render(<MockupsSurface active contract={contract} />);
    expect(screen.getByText("Open a mock-up from a chat, a ticket or Files.")).toBeTruthy();
    await openMockup("/work/topic-mockups/notify-settings.html");
    expect((await screen.findByTestId("mockup-review")).textContent).toBe(
      "notify-settings /work/topic-mockups/notify-settings.html",
    );
    expect(screen.getByText("Sandboxed")).toBeTruthy();
  });

  it("never shows an address, host or port as text", async () => {
    const { container } = render(<MockupsSurface active contract={contract} />);
    await openMockup("/work/topic-mockups/notify-settings.html");
    await screen.findByTestId("mockup-review");
    expect(container.textContent ?? "").not.toMatch(/https?:|lens-mockups\.invalid|localhost|127\.0\.0\.1/);
  });

  it("ignores a request aimed at another Mock-ups pane", async () => {
    render(<MockupsSurface active contract={contract} />);
    await openMockup("/work/mockups/a.html", "surface-other");
    expect(screen.queryByTestId("mockup-review")).toBeNull();
    expect(screen.getByText("Open a mock-up from a chat, a ticket or Files.")).toBeTruthy();
  });
});

describe("mock-up names", () => {
  it("names a mock-up by its file and folder", () => {
    expect(mockupName("/a/topic-mockups/notify-settings.html")).toBe("notify-settings");
    expect(mockupFolder("/a/topic-mockups/notify-settings.html")).toBe("topic-mockups");
  });
});
