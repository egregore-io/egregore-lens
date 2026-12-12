// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { installPhoneHistory, usePhoneHistory, usePhoneOverlay, usePhonePage } from "./phoneHistory";

let uninstall: () => void;
afterEach(() => { uninstall?.(); cleanup(); });

function Chat() {
  const [peek, setPeek] = useState(false);
  const [drawer, setDrawer] = useState("");
  const [page, setPage] = useState("chat");
  const nav = usePhoneHistory();
  usePhonePage("surface", page, setPage);
  usePhonePage("drawer", drawer, setDrawer);
  usePhoneOverlay(peek, () => { setPeek(true); return true; }, "T-123");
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

it("chat → ticket peek → open → browser Back → Android Back → Lens Forward", async () => {
  uninstall = installPhoneHistory();
  render(<Chat />);
  await settle();
  const scroller = screen.getByTestId("scroll-pane");
  scroller.scrollTop = 124;
  fireEvent.scroll(scroller);
  click("chip");
  await waitFor(() => expect(screen.getByText("Back").hasAttribute("disabled")).toBe(false));
  const count = history.length;
  click("chip");
  await settle();
  expect(history.length).toBe(count);
  click("Open");
  await waitFor(() => expect(history.length).toBe(count + 1));
  expect(JSON.stringify(history.state)).not.toContain("T-123");
  history.back();
  await screen.findByRole("dialog");
  expect(screen.getByText("chat")).toBeTruthy();
  const restored = screen.getByTestId("scroll-pane");
  expect(restored).not.toBe(scroller);
  vi.spyOn(restored, "getClientRects").mockReturnValue([new DOMRect()] as unknown as DOMRectList);
  await settle();
  expect(restored.scrollTop).toBe(124);
  expect(window.dispatchEvent(new Event("lens:android-back", { cancelable: true }))).toBe(false);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await settle();
  click("Forward");
  await screen.findByRole("dialog");
  await settle();
  click("Forward");
  await screen.findByText("ticket");
  await settle();
  click("Back");
  await screen.findByRole("dialog");
});

it("closes Files before leaving chat; new navigation discards the forward branch", async () => {
  uninstall = installPhoneHistory();
  render(<Chat />);
  await settle();
  click("Files");
  await settle();
  click("Back");
  await waitFor(() => expect(screen.queryByText("file")).toBeNull());
  expect(screen.getByText("chat")).toBeTruthy();
  await settle();
  click("chip");
  await settle();
  expect(screen.getByText("Forward").hasAttribute("disabled")).toBe(true);
});
