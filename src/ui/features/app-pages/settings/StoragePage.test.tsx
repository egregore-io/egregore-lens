// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { readStorage } from "@/runtime/storage";
import { StoragePage } from "./StoragePage";
import { plates, tree } from "./storageLayout";

vi.mock("@/runtime/storage", () => ({ readStorage: vi.fn() }));
afterEach(cleanup);
const row = { key:"one", label:"Sample", owner:"a", former:true, files:1, kind:"recording", inUse:false, modifiedAt:null, bytes:5000 };
const snapshot = { entries:[row, {...row,key:"other",kind:"logs",bytes:null,former:false}], disk:null, measuredAt:123 };

it("keeps partial totals explicit and opens former agents from the list", async () => {
  vi.mocked(readStorage).mockResolvedValue(snapshot);
  render(<StoragePage/>);
  fireEvent.click(await screen.findByLabelText("Open Chats in Lens"));
  fireEvent.click(screen.getByLabelText("Open Former agents"));
  expect(screen.getByText("Sample")).toBeTruthy();
  fireEvent.click(screen.getByText("All"));
  expect(screen.getByText("Unknown")).toBeTruthy();
  expect(screen.queryByText("Delete")).toBeNull();
  fireEvent.click(screen.getByText("Refresh"));
  expect(readStorage).toHaveBeenLastCalledWith(true);
});

it("keeps unknowns out of the area and fills the available space", () => {
  const boxes = plates(tree(snapshot.entries), 400, 320);
  expect(boxes.length).toBe(1);
  expect(boxes[0]).toMatchObject({ width:400, height:320, left:0, top:0 });
});
