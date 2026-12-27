// @vitest-environment jsdom
import { reviewEntry } from "./reviewEntryTestKit";
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ReviewLayer } from "./ReviewLayer";
import { ReviewPages } from "./ReviewPages";
import type { ReviewNote } from "./reviewTypes";

vi.mock("./ReviewMedia", async () => {
  const actual = await vi.importActual<typeof import("./ReviewMedia")>("./ReviewMedia");
  return {
    ...actual,
    useReviewPdf: (dataUrl: string | null) =>
      dataUrl
        ? {
            source: dataUrl,
            pdf: { numPages: dataUrl.includes("v1") ? 2 : 1 },
          }
        : undefined,
    ReviewPdfPage: ({ page }: { page: number }) => (
      <canvas aria-label={`PDF page ${page}`} />
    ),
  };
});

afterEach(cleanup);

function renderPdfReview(initialVersion: 1 | 2) {
  const onResolve = vi.fn().mockResolvedValue(undefined);
  const onReply = vi.fn().mockResolvedValue(undefined);
  const note: ReviewNote = {
    id: "n-appendix",
    number: 1,
    version: 1,
    anchor: { page: 2, x: 0.2, y: 0.2, width: 0.3, height: 0.1 },
    entries: [
      reviewEntry({ author: "Host", body: "Remove the appendix", time: "1m ago" }),
      reviewEntry({ author: "Triage", body: "Removed page 2 appendix.", time: "just now" }),
    ],
    resolved: false,
    state: "ready",
    addressedVersion: 2,
  };
  function Harness() {
    const [version, setVersion] = useState<number>(initialVersion);
    return (
      <ReviewLayer
        fileName="report.pdf"
        kind="pdf"
        versions={[
          { number: 1, author: "File" },
          { number: 2, author: "Triage" },
        ]}
        version={version}
        notes={[note]}
        onVersionChange={setVersion}
        onCreateNote={vi.fn().mockResolvedValue("new")}
        onReply={onReply}
        onResolve={onResolve}
        onDelete={vi.fn().mockResolvedValue(undefined)}
        onKeep={vi.fn().mockResolvedValue(undefined)}
        onSend={vi.fn().mockResolvedValue(undefined)}
        onSaveEdits={vi.fn().mockResolvedValue(undefined)}
        renderCanvas={(controls) => (
          <ReviewPages
            {...controls}
            kind="pdf"
            filePath="/work/report.pdf"
            projectRoot="/work"
            dataUrl={version === 1 ? "data:application/pdf;v1" : "data:application/pdf;v2"}
            texts={{}}
          />
        )}
      />
    );
  }
  render(<Harness />);
  return { onResolve, onReply };
}

it("opens a page-two discussion from the rail on v1 and on a shorter one-page v2", async () => {
  renderPdfReview(1);
  fireEvent.click(screen.getByText("Remove the appendix"));
  expect(screen.getByRole("dialog", { name: "Note 1" })).toBeTruthy();

  cleanup();
  const { onResolve, onReply } = renderPdfReview(2);
  fireEvent.click(screen.getByText("Remove the appendix"));
  const dialog = screen.getByRole("dialog", { name: "Note 1" });
  expect(within(dialog).getByText("Removed page 2 appendix.")).toBeTruthy();
  expect(within(dialog).getByText("Page 2 is not in v2.")).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Accept" }));
  await waitFor(() => expect(onResolve).toHaveBeenCalledWith("n-appendix", true));
  const reply = within(dialog).getByRole("textbox", { name: "Reply" });
  await waitFor(() => expect((reply as HTMLInputElement).readOnly).toBe(false));
  fireEvent.change(reply, { target: { value: "Looks clean" } });
  fireEvent.keyDown(reply, { key: "Enter", ctrlKey: true });
  await waitFor(() => expect(onReply).toHaveBeenCalledWith("n-appendix", "Looks clean", []));
});
