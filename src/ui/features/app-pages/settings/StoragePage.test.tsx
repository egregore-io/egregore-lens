// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { clearStorageCache, readStorage } from "@/runtime/storage";
import { StoragePage } from "./StoragePage";
import { plates, tree } from "./storageLayout";

vi.mock("@/runtime/storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/storage")>();
  return { ...actual, readStorage: vi.fn(), clearStorageCache: vi.fn() };
});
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

it("groups former single-file harness histories under former agents and marks incomplete snapshots", async () => {
  const harnessFormer = { key:"h1", label:"Old Harness", owner:"codex", former:true, files:1, kind:"harness", inUse:false, modifiedAt:1000, bytes:200 };
  const harnessActive = { key:"h2", label:"Current Harness", owner:"codex", former:false, files:1, kind:"harness", inUse:false, modifiedAt:2000, bytes:300 };
  vi.mocked(readStorage).mockResolvedValue({ entries:[harnessFormer, harnessActive], disk:null, measuredAt:456, incomplete:true });
  render(<StoragePage/>);
  expect(await screen.findByText(/Measured so far/)).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Open Chats of the agents"));
  expect(screen.getByText("Current Harness")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Open Former agents"));
  expect(screen.getByText("Old Harness")).toBeTruthy();
});

it("shows Lens parts and one plain line when Nexus lacks storage.list, with no delete text", async () => {
  const lensCache = { key:"lens:review-renditions", label:"Review previews", owner:null, former:false, files:2, kind:"cache", inUse:null, modifiedAt:1000, bytes:4096 };
  const lensWorking = { key:"lens:cache", label:"Lens working data", owner:null, former:false, files:3, kind:"other", inUse:null, modifiedAt:1000, bytes:8192 };
  const lensProjects = { key:"lens:projects:p1", label:"Project 1", owner:"p1", former:false, files:1, kind:"projects", inUse:null, modifiedAt:1000, bytes:2048 };
  vi.mocked(readStorage).mockResolvedValue({
    entries:[lensCache, lensWorking, lensProjects],
    disk:null,
    measuredAt:789,
    nexusStatus:"unsupported",
  });
  render(<StoragePage/>);
  expect(await screen.findByText("Nexus sizes come with the next Nexus.")).toBeTruthy();
  expect(screen.getByText("Caches")).toBeTruthy();
  expect(screen.getByText("Projects")).toBeTruthy();
  expect(screen.queryByText("Nexus unavailable")).toBeNull();
  fireEvent.click(screen.getByLabelText("Open Other"));
  expect(screen.getByText("Lens working data")).toBeTruthy();
  fireEvent.click(screen.getByText("All"));
  fireEvent.click(screen.getByLabelText("What is Projects?"));
  fireEvent.click(screen.getByLabelText("What is Caches?"));
  expect(screen.queryByText(/delete/i)).toBeNull();
});

it("shows finished loading and error states and hides internal ids from labels", async () => {
  let rejectFirst!: (err: Error) => void;
  vi.mocked(readStorage).mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));
  render(<StoragePage/>);
  expect(screen.getByText("Measuring storage")).toBeTruthy();
  rejectFirst(new Error("boom"));
  expect(await screen.findByText("Could not read storage")).toBeTruthy();
  expect(screen.queryByText("Refresh")).toBeNull();
  expect(screen.getAllByRole("button")).toHaveLength(1);
  const idRow = { key:"rec:id", label:"a_s_1234567890abcdef", owner:null, former:false, files:1, kind:"recording", inUse:false, modifiedAt:1000, bytes:1024 };
  vi.mocked(readStorage).mockResolvedValueOnce({ entries:[idRow], disk:null, measuredAt:999, nexusStatus:"ok" });
  fireEvent.click(screen.getByText("Try again"));
  fireEvent.click(await screen.findByLabelText("Open Chats in Lens"));
  expect(screen.getByText("Agent")).toBeTruthy();
  expect(screen.queryByText(/a_s_1234567890abcdef/)).toBeNull();
});

it("preserves prior sizes on refresh failure and clears the warning after a successful retry", async () => {
  const first = { entries:[{ ...row, key:"first", label:"Sample", bytes:5000 }], disk:null, measuredAt:1000, nexusStatus:"ok" as const };
  const second = { entries:[{ ...row, key:"second", label:"Sample", bytes:12000 }], disk:null, measuredAt:2000, nexusStatus:"ok" as const };
  vi.mocked(readStorage)
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error("refresh failed"))
    .mockResolvedValueOnce(second);
  render(<StoragePage/>);
  expect(await screen.findByText("5.0 KB")).toBeTruthy();
  fireEvent.click(screen.getByText("Refresh"));
  expect(await screen.findByText(/Could not refresh storage\./)).toBeTruthy();
  expect(screen.getByText("5.0 KB")).toBeTruthy();
  expect(screen.queryByText("Refresh")).toBeNull();
  expect(screen.getAllByText("Try again")).toHaveLength(1);
  fireEvent.click(screen.getByText("Try again"));
  expect(await screen.findByText("12 KB")).toBeTruthy();
  expect(screen.queryByText(/Could not refresh storage\./)).toBeNull();
  expect(screen.getByText("Refresh")).toBeTruthy();
});

it("offers Clear only for Window cache and Code cache and reports measured size change", async () => {
  const winCache = { key:"lens:Cache", label:"Window cache", owner:null, former:false, files:4, kind:"cache", inUse:null, modifiedAt:1000, bytes:5000 };
  const codeCache = { key:"lens:Code Cache", label:"Code cache", owner:null, former:false, files:2, kind:"cache", inUse:null, modifiedAt:1000, bytes:3000 };
  const previews = { key:"lens:review-renditions", label:"Review previews", owner:null, former:false, files:1, kind:"cache", inUse:null, modifiedAt:1000, bytes:2000 };
  const working = { key:"lens:cache", label:"Lens working data", owner:null, former:false, files:9, kind:"other", inUse:null, modifiedAt:1000, bytes:9000 };
  vi.mocked(readStorage).mockResolvedValueOnce({
    entries:[winCache, codeCache, previews, working],
    disk:null,
    measuredAt:111,
    nexusStatus:"ok",
  });
  vi.mocked(clearStorageCache).mockResolvedValueOnce({
    key:"lens:Cache",
    measuredBeforeBytes:5000,
    measuredAfterBytes:0,
    measuredDeltaBytes:5000,
    snapshot:{
      entries:[{ ...winCache, bytes:0, files:0 }, codeCache, previews, working],
      disk:null,
      measuredAt:222,
      nexusStatus:"ok",
    },
  });
  render(<StoragePage/>);
  fireEvent.click(await screen.findByLabelText("Open Caches"));
  const clearButtons = screen.getAllByText("Clear");
  expect(clearButtons.length).toBe(2);
  fireEvent.click(clearButtons[0]);
  expect(clearStorageCache).toHaveBeenCalledWith("lens:Cache");
  expect(await screen.findByText(/Cleared Window cache\. Measured size dropped by 5\.0 KB\./)).toBeTruthy();
  expect(screen.getAllByText("Clear")).toHaveLength(1);
  fireEvent.click(screen.getByText("All"));
  fireEvent.click(screen.getByLabelText("Open Other"));
  expect(screen.getByText("Lens working data")).toBeTruthy();
  expect(screen.queryByText("Clear")).toBeNull();
});
