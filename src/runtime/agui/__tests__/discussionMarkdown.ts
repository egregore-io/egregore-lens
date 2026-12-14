import { fireEvent, waitFor, within } from "@testing-library/react";
import { expect, vi } from "vitest";
import * as overlays from "@/ui/features/references/chips/referenceOverlay";
import discussionVerification from "./fixtures/discussion-verification-fixture.md?raw";

export { discussionVerification };

export const markdownFollowup = [
  "## Follow-up",
  "",
  "Build status: passed.",
  "Next step: install tomorrow.",
  "",
  "[report]: https://example.org/report",
  "",
  "<br>",
  "[Read this][report].",
  "",
  "<br>",
  "[Deployment notes][deploy].",
  "",
  "[deploy]: https://example.org/deploy",
  "",
  "<br>",
  "After the break, *continue*.",
  "",
  "- First check",
  "- Second check",
  "",
  "Compare **the result** for T-2 against `T-3`.",
  "",
  "In inline code write `<br>` literally. ![Proof diagram](https://example.org/records/proof.png)",
  "",
  "[Original T-4 discussion](https://example.org/records/T-4)",
  "",
  "```text",
  "Keep <br>, **this** and T-5 verbatim.",
  "```",
  "",
  "[Read adjacent definition][my-second] and [Working first definition][my-first].",
  "",
  "[my-first]: https://example.org/first",
  "<br>",
  "[my-second]: https://example.org/second",
  "",
  "[Read control][my-second-ok] and [First control][my-first-ok].",
  "",
  "[my-first-ok]: https://example.org/one",
  "[my-second-ok]: https://example.org/two",
  "",
].join("\n");

export async function expectDiscussionMarkdown(root: HTMLElement, expectTicketOpen?: (alias: string) => void) {
  const panel = within(root);
  const table = await panel.findByRole("table", {}, { timeout: 3000 });
  expect(within(table).getAllByRole("columnheader")).toHaveLength(6);
  const rows = within(table).getAllByRole("row");
  expect(rows).toHaveLength(3);
  const claude = within(rows[1]).getAllByRole("cell");
  expect(claude[0].querySelector("strong")?.textContent).toBe("Claude Code (claude)");
  expect(claude[2].querySelectorAll("br")).toHaveLength(2);
  expect(claude[2].querySelector("strong")?.textContent).toBe("Composer placeholder");
  expect(claude[2].textContent).not.toContain("<br>");
  expect(within(rows[2]).getAllByRole("cell")[0].querySelector("strong")?.textContent).toBe("Antigravity CLI (agy)");

  expect(panel.getByRole("heading", { level: 2, name: "Follow-up" })).toBeTruthy();
  expect.soft(panel.queryByRole("link", { name: "Read this" })?.getAttribute("href")).toBe("https://example.org/report");
  expect.soft(panel.queryByRole("link", { name: "Deployment notes" })?.getAttribute("href")).toBe("https://example.org/deploy");
  for (const [label, destination] of [
    ["Working first definition", "https://example.org/first"],
    ["First control", "https://example.org/one"],
    ["Read control", "https://example.org/two"],
    ["Read adjacent definition", "https://example.org/second"],
  ]) {
    expect.soft(panel.queryByRole("link", { name: label })?.getAttribute("href"), label).toBe(destination);
  }
  const status = [...root.querySelectorAll("p")].find(node => node.textContent?.includes("Build status: passed."));
  expect(status).toBeTruthy();
  if (status?.textContent?.includes("Next step: install tomorrow.")) {
    expect.soft(status.querySelector("br"), "consecutive authored lines need a visible break").toBeTruthy();
  } else {
    expect.soft(status?.nextElementSibling?.textContent).toBe("Next step: install tomorrow.");
  }
  const continued = panel.getByText("continue", { selector: "em" });
  expect(continued.parentElement?.querySelector("br")).toBeTruthy();
  expect(panel.getByText("Second check").closest("li")).toBeTruthy();
  expect(panel.getByText("the result", { selector: "strong" })).toBeTruthy();
  const link = panel.getByRole("link", { name: "Original T-4 discussion" });
  expect(link.getAttribute("href")).toBe("https://example.org/records/T-4");
  expect(link.querySelector("button, .lens-refchip")).toBeNull();
  // The syntax renderer replaces a plain pre asynchronously on a cold load.
  await waitFor(() => expect(root.querySelector("pre code .lens-chat-code-linebody")).toBeTruthy(), { timeout: 3000 });
  const fence = root.querySelector("pre code");
  expect(fence?.querySelector(".lens-chat-code-linebody")?.textContent).toBe("Keep <br>, **this** and T-5 verbatim.");
  expect(fence?.querySelector("br, button, .lens-refchip")).toBeNull();
  expect(panel.getByText("<br>", { selector: "code" }).querySelector("br")).toBeNull();
  expect(panel.getByText("Proof diagram")).toBeTruthy();
  expect(root.querySelector('img[src="https://example.org/records/proof.png"]')).toBeNull();

  const open = vi.spyOn(overlays, "openReferenceOverlay").mockReturnValue(true);
  try {
    for (const alias of ["T-2", "T-3"]) {
      const chip = panel.getByRole("button", { name: alias });
      fireEvent.click(chip);
      await waitFor(() => {
        if (expectTicketOpen) expectTicketOpen(alias);
        else expect(open).toHaveBeenCalledWith({ kind: "ticket", alias, from: chip });
      });
    }
  } finally {
    open.mockRestore();
  }
}
