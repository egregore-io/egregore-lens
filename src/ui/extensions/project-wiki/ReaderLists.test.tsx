// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { AssistantMarkdown } from "@/ui/extensions/host";
import { literalPlaceholders } from "./ReaderProse";
import { ReaderLists, ReaderListItem, ReaderSession } from "./ReaderLists";

afterEach(cleanup);

function show(markdown: string, discuss?: (quote: string, draft: string) => void) {
  return render(<ReaderSession><ReaderLists block="test" markdown={markdown} discuss={discuss} hasDraft={false}>
    <AssistantMarkdown mode="static" content={literalPlaceholders(markdown)} components={{ li: ReaderListItem }} />
  </ReaderLists></ReaderSession>);
}

it("offers personal checks only for explicit verification steps", async () => {
  show("1. Ordinary item\n\n**Check it yourself**\n1. Inspect the result.\n2. Open `git log`.\n3. Find \"updated <time>\" in the byline.");
  const first = await screen.findByRole("checkbox", { name: "Inspect the result." });
  expect(screen.getAllByRole("checkbox")).toHaveLength(3);
  expect(screen.getByRole("checkbox", { name: /<time>/ })).toBeTruthy();
  fireEvent.click(first);
  expect((first as HTMLInputElement).checked).toBe(true);
});

it("prepares a quoted review draft only when explicitly requested", async () => {
  const discuss = vi.fn();
  show("1. **Who publishes?** A: A reviewer. B: The operator. *Recommended: B.*", discuss);
  fireEvent.click(await screen.findByRole("button", { name: /The operator/ }));
  expect(discuss).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Add to review" }));
  expect(discuss).toHaveBeenCalledWith("Who publishes?", "B: The operator.");
});

it("keeps ordinary prose and questions with links intact", async () => {
  show("1. **Which?** A: [One](https://example.org). B: Another.\n2. **Why?** A: One. C: Three.", vi.fn());
  await screen.findByText("Why?");
  expect(screen.queryByRole("button", { name: "Add to review" })).toBeNull();
});

it("aligns numbered labels without rewriting the text or swallowing the link", async () => {
  const view = show("- **047 · Home** — Open [the guide](https://example.org).\n- **Ordinary item** — stays a bullet.");
  await screen.findByText("Ordinary item");
  const rows = view.container.querySelectorAll("li");
  expect(rows[0].querySelector(".nr-entry-id")?.textContent).toBe("047 · ");
  expect(rows[0].textContent).toBe("047 · Home — Open the guide.");
  expect(rows[0].querySelector("a,button")?.textContent).toContain("the guide");
  expect(rows[1].querySelector(".nr-entry-id")).toBeNull();
});
