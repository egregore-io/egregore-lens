// @vitest-environment jsdom
import { fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { expect, it } from "vitest";
import type { SurfaceInstanceStateContract } from "@/ui/workbench/contracts";
import { useFilesScroll } from "./useFilesScroll";

it("restores the working tree and only the selected file's scroll after remount", () => {
  const state: SurfaceInstanceStateContract = {
    snapshot: {},
    patch(fields) { this.snapshot = { ...this.snapshot, ...fields }; },
    reset() {},
  };
  function Files({ path }: { path: string }) {
    const root = useRef<HTMLDivElement>(null);
    useFilesScroll(root, state, path, false);
    return <div ref={root}>
      <div className="file-tree" />
      <div key={path} className="file-preview-main"><div className="cm-scroller" /></div>
    </div>;
  }
  const first = render(<Files path="/a" />);
  const tree = first.container.querySelector(".file-tree")!;
  const code = first.container.querySelector(".cm-scroller")!;
  fireEvent.scroll(tree, { target: { scrollTop: 76 } });
  fireEvent.scroll(code, { target: { scrollTop: 450 } });
  first.rerender(<Files path="/b" />);
  expect(first.container.querySelector(".cm-scroller")!.scrollTop).toBe(0);
  first.unmount();
  const restored = render(<Files path="/a" />);
  expect(restored.container.querySelector(".file-tree")!.scrollTop).toBe(76);
  expect(restored.container.querySelector(".cm-scroller")!.scrollTop).toBe(450);
  restored.unmount();
});

it("preserves a restored offset through CodeMirror measurement and yields to user input", async () => {
  const state: SurfaceInstanceStateContract = {
    snapshot: { filesScroll: [[".cm-scroller:/a", 1500]] },
    patch() {},
    reset() {},
  };
  function Files() {
    const root = useRef<HTMLDivElement>(null);
    useFilesScroll(root, state, "/a", false);
    return <div data-testid="host" ref={root} />;
  }
  const view = render(<Files />);
  const code = document.createElement("div");
  code.className = "cm-scroller";
  Object.defineProperties(code, {
    clientHeight: { value: 673 },
    scrollHeight: { value: 4666 },
  });
  view.getByTestId("host").append(code);
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  await Promise.resolve();
  await frame();
  await frame();
  expect(code.scrollTop).toBe(1500);
  code.scrollTop = 1849;
  await frame();
  expect(code.scrollTop).toBe(1500);
  fireEvent.wheel(code);
  code.scrollTop = 1700;
  await frame();
  expect(code.scrollTop).toBe(1700);
  view.unmount();
});
