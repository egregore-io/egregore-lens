// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ReviewSendIsland } from "./ReviewSendIsland";
import type { ReviewSendRoute } from "./reviewTypes";

afterEach(cleanup);

const ROUTE: ReviewSendRoute = {
  key: "agent:maya",
  label: "Maya",
  seed: "maya",
  noteIds: ["n1"],
};

describe("ReviewSendIsland", () => {
  it("keeps send failure alerts visible and suppresses the hover list when send reports a problem", () => {
    const { container } = render(
      <ReviewSendIsland
        waiting={1}
        routes={[ROUTE]}
        numberOf={() => 1}
        phase={{
          kind: "sent",
          count: 1,
          report: {
            sent: [],
            failed: [{ label: "Maya", error: "Nexus did not allow this here." }],
            notices: [],
          },
        }}
        onSend={vi.fn()}
      />,
    );

    const island = screen.getByRole("group", { name: "Send waiting notes" });
    expect(island.getAttribute("data-has-problems")).toBe("true");
    expect(screen.getByRole("alert").textContent).toContain("Not sent to @Maya: Nexus did not allow this here.");
    expect(container.querySelector(".review-send-pop")).toBeNull();

    const css = readFileSync(path.join(process.cwd(), "src/ui/features/explorer/review/ReviewLayer.css"), "utf8");
    expect(css).toContain(
      '.review-send-island:is(:hover, :focus-within)[data-state="ready"]:not([data-has-problems="true"]) > .review-send-result',
    );
  });

  it("still renders the hover list when notes wait with no send failure", () => {
    const { container } = render(
      <ReviewSendIsland
        waiting={1}
        routes={[ROUTE]}
        numberOf={() => 1}
        phase={{ kind: "ready" }}
        onSend={vi.fn()}
      />,
    );

    const island = screen.getByRole("group", { name: "Send waiting notes" });
    expect(island.getAttribute("data-has-problems")).toBeNull();
    expect(container.querySelector(".review-send-pop")).not.toBeNull();
  });
});
