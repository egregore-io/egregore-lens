// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PageApproval } from "./PageApproval";

const read = vi.hoisted(() => vi.fn());
const approve = vi.hoisted(() => vi.fn());
vi.mock("@/ui/extensions/host", () => ({
  readProjectPageReview: read, approveProjectPage: approve, projectPageRefusalOf: (e: unknown) => e,
}));

const base = { project_id: "p", slug: "pilot", kind: "plans", sha256: "a".repeat(64) };
afterEach(() => { cleanup(); vi.resetAllMocks(); });
async function confirm() {
  fireEvent.click(await screen.findByText("Approve current revision"));
  expect(approve).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Confirm approval"));
}

it("requires explicit confirmation and applies only the returned exact receipt", async () => {
  read.mockResolvedValue({ ...base, approved: false });
  approve.mockResolvedValue({ ...base, approved: true });
  render(<PageApproval {...base} blocked={false} />);
  await confirm();
  expect(approve).toHaveBeenCalledWith({ ...base, confirmed: true });
  await screen.findByText("Approved · aaaaaaaa");
});

it("discards a confirmation on edits and ignores a late receipt from another project", async () => {
  let answer!: (value: unknown) => void;
  read.mockResolvedValueOnce(base).mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
    .mockResolvedValueOnce({ ...base, project_id: "b", approved: false });
  const { rerender } = render(<PageApproval {...base} blocked={false} />);
  fireEvent.click(await screen.findByText("Approve current revision"));
  rerender(<PageApproval {...base} blocked />);
  expect(screen.queryByText("Confirm approval")).toBeNull();
  rerender(<PageApproval {...base} project_id="b" blocked={false} />);
  answer({ ...base, approved: true });
  await screen.findByText("Approve current revision");
  expect(screen.queryByText(/Approved ·/)).toBeNull();
  expect(approve).not.toHaveBeenCalled();
});

it("requires reload after a concurrent edit, even if the replacement has an approval", async () => {
  read.mockResolvedValue({ ...base, approved: false });
  approve.mockResolvedValue({ ...base, sha256: "b".repeat(64), approved: true });
  render(<PageApproval {...base} blocked={false} />);
  await confirm();
  expect((await screen.findByRole("alert")).textContent).toContain("Page changed");
  expect(screen.queryByText(/Approved ·/)).toBeNull();
});

it("leaves a refused revision unapproved", async () => {
  read.mockResolvedValue(base);
  approve.mockRejectedValue({ code: "page_changed" });
  render(<PageApproval {...base} blocked={false} />);
  await confirm();
  expect((await screen.findByRole("alert")).textContent).toContain("Page changed");
});

it("keeps older hosts and excluded pages free of unusable review controls", async () => {
  read.mockRejectedValueOnce(new Error("unknown command 'projects.project_page_review'"));
  const { rerender } = render(<PageApproval {...base} blocked={false} />);
  await act(async () => {});
  expect(screen.queryByRole("button")).toBeNull();
  rerender(<PageApproval {...base} slug="index" blocked={false} />);
  expect(read).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button")).toBeNull();
});
