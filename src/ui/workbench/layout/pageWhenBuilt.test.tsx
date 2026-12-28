// @vitest-environment jsdom
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { usePageWhenBuilt } from "./pageWhenBuilt";

const page = (id: string, kind = "extension") => ({ id, kind, title: id }) as unknown as SurfaceInstance;
let root: Root;
let place: HTMLElement;
let show: (next: SurfaceInstance, atOnce?: boolean) => void;

function Pane({
  first,
  canStandIn,
}: {
  first: SurfaceInstance;
  canStandIn?: (prev: SurfaceInstance) => boolean;
}) {
  const [{ wanted, atOnce }, set] = useState({ wanted: first, atOnce: false });
  show = (next, now = false) => flushSync(() => set({ wanted: next, atOnce: now }));
  const shown = usePageWhenBuilt(wanted, { atOnce, canStandIn });
  return <><b>{wanted.id}</b><p>{shown?.id}</p></>;
}
const open = (first: SurfaceInstance, canStandIn?: (prev: SurfaceInstance) => boolean) =>
  flushSync(() => root.render(<Pane first={first} canStandIn={canStandIn} />));
const shown = () => place.querySelector("p")!.textContent;

beforeEach(() => {
  // The real order of things: what may wait is done after what was pressed.
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
  place = document.createElement("div");
  root = createRoot(place);
});
afterEach(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

it("keeps the page of before until the new one is built, while the name follows at once", async () => {
  open(page("agents"));
  show(page("jobs"));
  expect(place.querySelector("b")!.textContent).toBe("jobs");
  expect(shown()).toBe("agents");
  await vi.waitFor(() => expect(shown()).toBe("jobs"));
});

it("shows at once what is built already, and what comes after a shell that was closed", () => {
  open(page("agents"));
  show(page("jobs"), true);
  expect(shown()).toBe("jobs");
  show(page("shell", "terminal"), true);
  show(page("files"));
  expect(shown()).toBe("files");
});

it("ends with the page that was pressed last", async () => {
  open(page("agents"));
  show(page("jobs"));
  show(page("files"));
  expect(shown()).toBe("agents");
  await vi.waitFor(() => expect(shown()).toBe("files"));
});

it("switches immediately when the previous surface is closed or moved out of the leaf", () => {
  const liveInLeaf = new Set(["agents", "jobs"]);
  open(page("agents"), (prev) => liveInLeaf.has(prev.id));
  liveInLeaf.delete("agents");
  show(page("jobs"));
  expect(place.querySelector("b")!.textContent).toBe("jobs");
  expect(shown()).toBe("jobs");

  const movedInLeaf = new Set(["jobs", "files"]);
  open(page("jobs"), (prev) => movedInLeaf.has(prev.id));
  movedInLeaf.delete("jobs");
  show(page("files"));
  expect(shown()).toBe("files");
});

it("does not keep a previous chat standing in under the new label when canStandIn rejects it", () => {
  open(page("chat-a", "chat"), (prev) => prev.kind !== "chat");
  show(page("chat-b", "chat"));
  expect(place.querySelector("b")!.textContent).toBe("chat-b");
  expect(shown()).toBe("chat-b");
});
