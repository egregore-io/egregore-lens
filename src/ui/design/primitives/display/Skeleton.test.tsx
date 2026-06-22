// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Skeleton, SkeletonList } from "./Skeleton";

describe("Skeleton", () => {
  it("renders a block with the given width/height", () => {
    const { container } = render(<Skeleton width={120} height={10} />);
    const el = container.querySelector(".lens-skeleton") as HTMLElement;
    expect(el).toBeTruthy();
    expect(el.style.width).toBe("120px");
    expect(el.style.height).toBe("10px");
    expect(el.getAttribute("aria-hidden")).toBe("true");
  });
  it("SkeletonList renders N rows with leading squares and a status role", () => {
    const { container, getByRole } = render(<SkeletonList rows={4} leading rowHeight={40} />);
    expect(getByRole("status").getAttribute("aria-busy")).toBe("true");
    expect(container.querySelectorAll(".lens-skeleton-row").length).toBe(4);
    expect(container.querySelectorAll(".lens-skeleton-lead").length).toBe(4);
  });
});
