// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ResolvedFold, ResolvedLine, useResolvedFold, type ResolvedThread } from "./ResolvedFold";

const said = (id: string, kind: "user" | "agent", createdAt: number) => ({ id, author: { kind, label: "Harbor" }, createdAt });
const answered: ResolvedThread = { id: "answered", closedAt: 100, entries: [said("one", "user", 50), said("two", "agent", 150)] };
const quiet: ResolvedThread = { id: "quiet", closedAt: 100, entries: [said("three", "agent", 90)] };

function Page({ page = "a", threads = [answered, quiet] }: { page?: string; threads?: ResolvedThread[] }) {
  const fold = useResolvedFold(page);
  return (
    <ResolvedFold threads={threads} shown={fold.shown} onToggle={fold.toggle}>
      {threads.map((thread) => (
        <ResolvedLine key={thread.id} thread={thread} words={`About ${thread.id}`} who="You" when={null}
          open={fold.threads.includes(thread.id)} onToggle={() => fold.toggleThread(thread.id)}>All of {thread.id}</ResolvedLine>
      ))}
    </ResolvedFold>
  );
}
const line = () => screen.getByRole("button", { name: /^Resolved 2/ });
beforeEach(() => localStorage.clear());
afterEach(cleanup);

it("marks an answer that came after it was resolved, until that discussion was opened", () => {
  render(<Page />);
  expect(line().textContent).toContain("New answer");
  expect(screen.queryByText("About quiet")).toBeNull();
  fireEvent.click(line());
  expect(line().textContent).toContain("New answer");
  fireEvent.click(screen.getByRole("button", { name: /About answered/ }));
  expect(screen.getByText("All of answered")).toBeTruthy();
  expect(line().textContent).not.toContain("New answer");
  expect(screen.queryByRole("img", { name: "New answer" })).toBeNull();
});

it("keeps what was opened through a shut fold, and starts folded on another page", () => {
  const view = render(<Page />);
  fireEvent.click(line());
  fireEvent.click(screen.getByRole("button", { name: /About quiet/ }));
  fireEvent.click(line());
  expect(line().getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(line());
  expect(screen.getByText("All of quiet")).toBeTruthy();
  view.rerender(<Page page="b" />);
  expect(line().getAttribute("aria-expanded")).toBe("false");
});
