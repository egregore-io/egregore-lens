// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AssistantMarkdown } from "@/ui/extensions/host";
import { readerProse, sourcePreamble } from "./ReaderProse";

afterEach(cleanup);

describe("Nerve Center reading projection", () => {
  it("breaks long prose between sentences without losing words or inline markup", async () => {
    const text = "Open the guide for a walkthrough of the project settings. The preview shows the last confirmed revision. ".repeat(3);
    const source = text + "**Comments stay anchored** to the original passage. " + text + "Check the log with `git log`.";
    const { container } = render(<AssistantMarkdown mode="static" content={source} components={readerProse} />);
    await waitFor(() => expect(container.querySelectorAll(".nr-point").length).toBeGreaterThan(1));
    expect(container.querySelector(".nr-lead")?.textContent).toContain("Open the guide");
    expect(container.querySelector("code")?.textContent).toBe("git log");
    expect(container.querySelector("[data-reader-groups]")?.textContent).toBe(source.replaceAll("**", "").replaceAll("`", ""));
  });

  it("leaves short passages, commands, and code examples alone", async () => {
    const example = "A sentence only in a code sample. ".repeat(20);
    const { container } = render(<AssistantMarkdown mode="static" components={readerProse}
      content={`## 3. Example\n\nShort introduction.\n\n~~~text\n${example}\n~~~`} />);
    await waitFor(() => expect(container.querySelector(".nr-number")?.textContent).toBe("3."));
    expect(container.querySelector(".nr-point")).toBeNull();
    await waitFor(() => expect(container.querySelector("pre")?.textContent).toContain("A sentence only"));
  });

  it("keeps the source of a grouped reference list and never moves a normal lead", () => {
    const log = "aa1efdbc, first; 04a8da78, second; 2be33d99, third";
    const material = "Background.\n\n- Files in this project\n- Proposal (" + log + ").";
    expect(sourcePreamble(material)).toEqual({ history: log, material });
    expect(sourcePreamble("Background.\n\n- One item.\n- Second item.")).toBeNull();
    expect(sourcePreamble("~~~text\n" + material + "\n~~~")).toBeNull();
    expect(sourcePreamble(material + "\n\nImportant steps.")).toBeNull();
  });
});
