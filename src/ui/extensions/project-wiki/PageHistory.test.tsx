// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import { PageHistoryDoor, resetPageHistoryForTests } from "./PageHistory";

const api = vi.hoisted(() => ({
  history: vi.fn(), diff:vi.fn(), inventory:vi.fn(), enroll:vi.fn(), rulings:vi.fn(),
}));
vi.mock("@/ui/extensions/host", () => ({
  createExtensionStorage: () => ({}),
  readProjectPageHistory: api.history, readProjectPageDiff:api.diff,
  readProjectPageInventory:api.inventory, enrollProjectPages:api.enroll,
  usePageRulingsReader:()=>api.rulings,
  ReferenceAnchor:({children}:{children:string}) => <a href="#now">{children}</a>,
  referenceFor: (id:string)=>({kind:"decision",value:id}),
}));

const props = {projectId:"a",kind:"plans",slug:"demo",pagePath:"/repo/plans/demo.md",updatedAt:1,label:"Updated"};
const entry = {commit:"a1", writer_label:"Jo",recorded_at:1000,saved_at:999,recorded_by_lens:true};
const versions = {state:"ok", entries:[entry,{...entry,commit:"a2",writer_label:"Lee"}],pending:[],has_more:false};
beforeEach(()=>{
  vi.resetAllMocks();
  resetPageHistoryForTests();
  api.history.mockResolvedValue(versions);
  api.rulings.mockResolvedValue(new Map([["D-1","Approved"]]));
  api.diff.mockResolvedValue({commit:"a1",path:"plans/demo.md",text:"@@ -1 +1 @@\n-old\n+new",added:1,removed:1,content:'<Decision id="D-1" />'});
});
afterEach(async () => {
  cleanup();
  // Radix restores focus on the next turn. Keep this jsdom realm alive for it.
  await new Promise(resolve => setTimeout(resolve, 0));
});
function open() {
  const view=render(<PageHistoryDoor {...props} />);
  fireEvent.click(screen.getByRole("button",{name:"Updated"}));
  return view;
}
it("offers an explicit baseline for the exact reviewed inventory and never enrolls on read",async()=>{
  api.history.mockResolvedValueOnce({state:"not_enrolled",entries:[],pending:[]});
  api.inventory.mockResolvedValue({state:"not_enrolled",digest:"ab",tracked_count:8,excluded_count:3});
  api.enroll.mockResolvedValue({status:"enrolled",deferred:[]});
  open();
  await screen.findByText("8 included · 3 excluded");
  expect(api.enroll).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button",{name:"Start history for this project"}));
  await screen.findByText("Jo");
  expect(api.enroll).toHaveBeenCalledWith("a","ab");
});
it("renders diff and as-of ruling, and leaves the old page source inert",async()=>{
  open();
  await screen.findByText(/D-1 then · Approved/);
  expect(api.rulings).toHaveBeenCalledWith("a",new Set(["D-1"]),999);
  expect(screen.getByText("Today’s ruling")).toBeTruthy();
  expect(screen.getByText("-old").getAttribute("data-sign")).toBe("-");
  expect(screen.getByText("+new").getAttribute("data-sign")).toBe("+");
  fireEvent.click(screen.getByRole("button",{name:"Read this version"}));
  expect(screen.getByText('<Decision id="D-1" />')).toBeTruthy();
});
it("does not show a late answer from another project with the same filename",async()=>{
  let release!:(value:unknown)=>void;
  api.history.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  api.history.mockResolvedValueOnce({state:"ok", entries:[],pending:[]});
  const view=open();
  await waitFor(()=>expect(api.history).toHaveBeenCalled());
  view.rerender(<PageHistoryDoor {...props} projectId="b"/>);
  await screen.findByText("No recorded versions.");
  release(versions);
  await waitFor(()=>expect(screen.queryByText("Jo")).toBeNull());
  expect(api.diff).not.toHaveBeenCalled();
});

it("paints the saved page history while a new commit is being checked", async () => {
  const view = open();
  await screen.findByText("Jo");
  view.unmount();
  let resolve!: (result: unknown) => void;
  api.history.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  open();
  expect(screen.getByText("Jo")).toBeTruthy();
  resolve({ ...versions, entries: [{ ...entry, writer_label: "Sam" }] });
  await screen.findByText("Sam");
  expect(screen.queryByText("Jo")).toBeNull();
});
