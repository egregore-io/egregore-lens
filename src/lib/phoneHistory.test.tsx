// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { installPhoneHistory, usePhoneHistory, usePhonePreview, usePhonePage } from "./phoneHistory";

let uninstall: () => void;
afterEach(() => { uninstall?.(); cleanup(); });

function Chat() {
  const [peek, setPeek] = useState(false);
  const [drawer, setDrawer] = useState("");
  const [page, setPage] = useState("chat");
  const nav = usePhoneHistory();
  usePhonePage("surface", page, setPage);
  usePhonePreview(!!drawer, () => setDrawer(""));
  usePhonePreview(peek, () => setPeek(false));
  return <>
    <span key={page} data-testid="scroll-pane">{page}</span>
    <button disabled={!nav.canGoBack} onClick={nav.back}>Back</button>
    <button disabled={!nav.canGoForward} onClick={nav.forward}>Forward</button>
    <button onClick={() => setDrawer("file")}>Files</button>
    <button onClick={() => setPeek(true)}>chip</button>
    {drawer && <aside>{drawer}</aside>}
    {peek && <div role="dialog" data-phone-history-overlay="" onKeyDown={e => {
      if (e.key === "Escape") setPeek(false);
    }}>
      <button onClick={() => { setPeek(false); setPage("ticket"); }}>Open</button>
    </div>}
  </>;
}

const click = (name: string) => fireEvent.click(screen.getByText(name));
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 90)); });

function Files({ initial }: { initial: string | null }) {
  const [tab, setTab] = useState(initial);
  const [peek, setPeek] = useState(false);
  const nav = usePhoneHistory();
  usePhonePage("surface", "workspace", () => {});
  usePhonePage("files:workspace", tab, setTab);
  usePhonePreview(peek, () => setPeek(false));
  return <>
    <output>{tab === null ? "Loading" : tab || "All files"}</output>
    <button onClick={() => setTab("/a.md")}>Open A</button>
    <button onClick={() => setTab("/b.md")}>Open B</button>
    <button onClick={() => setPeek(true)}>Peek</button>
    {peek && <aside>Preview</aside>}
    <button disabled={!nav.canGoBack} onClick={nav.back}>Back</button>
    <button disabled={!nav.canGoForward} onClick={nav.forward}>Forward</button>
  </>;
}

it("switching files keeps one editor visit above the tree and a peek adds none", async () => {
  uninstall = installPhoneHistory();
  render(<Files initial="" />);
  await settle();
  const tree = history.state.at;
  click("Open A");
  await settle();
  click("Open B");
  await settle();
  click("Peek");
  await settle();
  expect(history.state.at).toBe(tree + 1);
  history.back();
  await waitFor(() => expect(screen.queryByText("Preview")).toBeNull());
  await waitFor(() => expect(history.state.at).toBe(tree + 1));
  expect(screen.getByText("/b.md")).toBeTruthy();
  history.back();
  await screen.findByText("All files");
  await settle();
  click("Forward");
  await screen.findByText("/b.md");
  await settle();
  window.dispatchEvent(new Event("lens:android-back", { cancelable: true }));
  await screen.findByText("All files");
  await settle();
  expect(history.state.at).toBe(tree);
});

it.each(["/a.md", null])("Back reaches the tree on direct or lazy Files entry (%s)", async initial => {
  uninstall = installPhoneHistory();
  render(<Files initial={initial} />);
  await settle();
  if (initial === null) {
    click("Open A");
    await settle();
  }
  expect(screen.getByText("/a.md")).toBeTruthy();
  expect(history.state.at).toBe(1);
  expect(JSON.stringify(history.state)).not.toContain("/a.md");
  click("Back");
  await screen.findByText("All files");
  await settle();
  expect(history.state.at).toBe(0);
});

it("chat → ticket peek → open → browser Back → Android Back → Lens Forward", async () => {
  uninstall = installPhoneHistory();
  render(<Chat />);
  await settle();
  const scroller = screen.getByTestId("scroll-pane");
  scroller.scrollTop = 124;
  fireEvent.scroll(scroller);
  const count = history.length;
  click("chip");
  await waitFor(() => expect(screen.getByText("Back").hasAttribute("disabled")).toBe(false));
  click("chip");
  await settle();
  expect(history.length).toBe(count);
  click("Open");
  await waitFor(() => expect(history.length).toBe(count + 1));
  expect(JSON.stringify(history.state)).not.toContain("T-123");
  history.back();
  await screen.findByText("chat");
  expect(screen.queryByRole("dialog")).toBeNull();
  const restored = screen.getByTestId("scroll-pane");
  expect(restored).not.toBe(scroller);
  vi.spyOn(restored, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  await settle();
  expect(restored.scrollTop).toBe(124);
  click("chip");
  await settle();
  expect(window.dispatchEvent(new Event("lens:android-back", { cancelable: true }))).toBe(false);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await settle();
  click("Forward");
  await screen.findByText("ticket");
  await settle();
  click("Back");
  await screen.findByText("chat");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("Files never enters history; Back closes the top layer only", async () => {
  uninstall = installPhoneHistory();
  render(<Chat />);
  await settle();
  const before = history.state.at;
  click("Files");
  await settle();
  expect(history.state.at).toBe(before);
  click("Back");
  await waitFor(() => expect(screen.queryByText("file")).toBeNull());
  expect(screen.getByText("chat")).toBeTruthy();
  await settle();
  click("chip");
  await settle();
  expect(screen.getByText("Forward").hasAttribute("disabled")).toBe(true);
  click("Back");
  await settle();
  expect(screen.queryByRole("dialog")).toBeNull();
  click("Files");
  await screen.findByText("file");
  await settle();
  click("chip");
  await settle();
  const index = history.state.at;
  history.back();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(history.state.at).toBe(index));
  expect(screen.getByText("file")).toBeTruthy();
  history.back();
  await waitFor(() => expect(screen.queryByText("file")).toBeNull());
  expect(screen.queryByRole("dialog")).toBeNull();
});

function DrawerWithSheet() {
  const [drawer, setDrawer] = useState(true);
  const [sheet, setSheet] = useState(false);
  usePhonePage("surface", "workspace", () => {});
  usePhonePreview(drawer, () => setDrawer(false));
  return <>
    {drawer ? <aside>Mock-ups drawer</aside> : null}
    <button onClick={() => setSheet(true)}>Approve</button>
    {sheet ? <div role="dialog" aria-label="Review D1"><button onClick={() => setSheet(false)}>Done</button></div> : null}
  </>;
}

it("closing a sheet opened inside a drawer goes back over the sheet only and keeps the drawer", async () => {
  // jsdom lays nothing out; the history only tracks dialogs that are on screen.
  const rects = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  onTestFinished(() => rects.mockRestore());
  uninstall = installPhoneHistory();
  render(<DrawerWithSheet />);
  await settle();
  const base = history.state?.at ?? -1;
  click("Approve");
  await settle();
  expect(history.state.at).toBe(base + 1);
  click("Done");
  await settle();
  await waitFor(() => expect(history.state.at).toBe(base));
  await settle();
  expect(screen.getByText("Mock-ups drawer")).toBeTruthy();
});
