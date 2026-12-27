// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LensRuntimeContract } from "@/runtime";
import { closeIfGoverned } from "./readyClose";
import { builtInColumns, __actionColumnsTest } from "./actionBoardColumns";

afterEach(() => __actionColumnsTest.reset());

function fixture(status = "ready", governed = true) {
  __actionColumnsTest.reset();
  const columns = builtInColumns("scope");
  columns.columns = columns.columns.filter(c => c.id !== "ready");
  if (governed) columns.columns.push({ ...columns.columns[0], id: "ready", kind: "review" });
  __actionColumnsTest.publish(columns);
  const item = { id: "a", egregoreProjectId: "scope", updatedAt: 12, status };
  const closeBoardItem = vi.fn().mockResolvedValue({ ok: true });
  const list = vi.fn().mockResolvedValueOnce({ items: [item] })
    .mockResolvedValue({ items: [{ ...item, status: "done", updatedAt: 13 }] });
  const close = () => closeIfGoverned({ list, closeBoardItem } as unknown as LensRuntimeContract["actionItems"],
    "a", "done", { expectedProjectId:"scope", expectedUpdatedAt:12, updateNote:"Verified" }, () => true);
  return { close, closeBoardItem, list };
}

describe("Board server-authorized Close", () => {
  it("uses the canonical saved ticket without another list read", async () => {
    const { close, closeBoardItem, list } = fixture();
    const canonicalItem = { id: "a", egregoreProjectId: "scope", updatedAt: 14, status: "done" };
    closeBoardItem.mockResolvedValue({ ok: true, canonicalItem });
    await expect(close()).resolves.toEqual(canonicalItem);
    expect(list).toHaveBeenCalledTimes(1);
  });
  it("keeps the ticket's number when the answer leaves it out", async () => {
    const { close, closeBoardItem, list } = fixture();
    const item = { id: "a", egregoreProjectId: "scope", updatedAt: 12, status: "ready", ref: "T-9" };
    list.mockReset().mockResolvedValue({ items: [item] });
    closeBoardItem.mockResolvedValue({ ok: true, canonicalItem: { id: "a", egregoreProjectId: "scope", updatedAt: 14, status: "done" } });
    await expect(close()).resolves.toMatchObject({ status: "done", ref: "T-9" });
  });
  it("never falls back to a plain Done write when Ready is missing", async () => {
    const { close, closeBoardItem } = fixture("todo", false);
    closeBoardItem.mockResolvedValue({ ok:false, code:"NOT_READY", message:"Not ready" });
    await expect(close()).rejects.toMatchObject({ code:"NOT_READY" });
    expect(closeBoardItem).toHaveBeenCalledOnce();
  });
  it("closes through the server even when the column snapshot predates Ready", async () => {
    const { close, closeBoardItem } = fixture("ready", false);
    expect(await close()).toMatchObject({ status: "done" });
    expect(closeBoardItem).toHaveBeenCalledOnce();
  });
  it("allows an operator to close from review when the server accepts it", async () => {
    const { close, closeBoardItem } = fixture("in_review");
    await expect(close()).resolves.toMatchObject({status:"done"});
    expect(closeBoardItem).toHaveBeenCalledOnce();
  });
  it("returns the canonical saved ticket and sends the note once", async () => {
    const { close, closeBoardItem } = fixture();
    expect(await close()).toMatchObject({ id:"a", status:"done", updatedAt:13 });
    expect(closeBoardItem).toHaveBeenCalledWith({ itemId:"a", reason:"Verified", expectedProjectId:"scope", expectedUpdatedAt:12 });
  });
  it("surfaces close-policy refusal without a legacy fallback", async () => {
    const { close, closeBoardItem } = fixture();
    closeBoardItem.mockResolvedValue({ ok:false, message:"Policy refused" });
    await expect(close()).rejects.toThrow("Policy refused");
  });
  it("does not close a moved ticket", async () => {
    const { close, closeBoardItem, list } = fixture();
    list.mockReset().mockResolvedValue({ items: [{ id:"a", status:"ready", egregoreProjectId:"other", updatedAt:12 }] });
    await expect(close()).rejects.toThrow("changed");
    expect(closeBoardItem).not.toHaveBeenCalled();
  });
});
