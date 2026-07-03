// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AsyncListBoundary } from "./AsyncListBoundary";

afterEach(cleanup);

describe("AsyncListBoundary", () => {
  it("renders the loading fallback only for first-load empty lists", () => {
    const { rerender } = render(
      <AsyncListBoundary
        loading
        isEmpty
        loadingFallback={<div role="status" aria-label="Loading rows" />}
        emptyFallback={<div>No rows yet</div>}
      >
        <div>Rows</div>
      </AsyncListBoundary>,
    );

    expect(screen.getByRole("status", { name: "Loading rows" })).toBeTruthy();
    expect(screen.queryByText("Rows")).toBeNull();

    rerender(
      <AsyncListBoundary
        loading
        isEmpty={false}
        loadingFallback={<div role="status" aria-label="Loading rows" />}
        emptyFallback={<div>No rows yet</div>}
      >
        <div>Rows</div>
      </AsyncListBoundary>,
    );

    expect(screen.getByText("Rows")).toBeTruthy();
    expect(screen.queryByRole("status", { name: "Loading rows" })).toBeNull();
  });

  it("renders the empty fallback when ready with no rows", () => {
    render(
      <AsyncListBoundary
        loading={false}
        isEmpty
        loadingFallback={<div>Loading rows</div>}
        emptyFallback={<div>No rows yet</div>}
      >
        <div>Rows</div>
      </AsyncListBoundary>,
    );

    expect(screen.getByText("No rows yet")).toBeTruthy();
    expect(screen.queryByText("Rows")).toBeNull();
  });

  it("can wrap rendered list content with a shared class", () => {
    const { container } = render(
      <AsyncListBoundary
        loading={false}
        isEmpty={false}
        loadingFallback={<div>Loading rows</div>}
        emptyFallback={<div>No rows yet</div>}
        contentClassName="list-shell"
      >
        <div>Rows</div>
      </AsyncListBoundary>,
    );

    expect(container.querySelector(".list-shell")?.textContent).toBe("Rows");
  });

  it("keeps ready empty collection content when no empty fallback is provided", () => {
    render(
      <AsyncListBoundary
        loading={false}
        isEmpty
        loadingFallback={<div>Loading rows</div>}
      >
        <button type="button">Create row</button>
      </AsyncListBoundary>,
    );

    expect(screen.getByRole("button", { name: "Create row" })).toBeTruthy();
  });
});
