// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { RailGlide } from "./RailGlide";

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("carries the highlight from the row before to the one that opens, and only then", async () => {
  const cancel = vi.fn();
  const animate = vi.fn((_steps: Keyframe[], _timing: KeyframeAnimationOptions) => ({ cancel }) as unknown as Animation);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  Object.defineProperty(HTMLElement.prototype, "animate", { configurable: true, value: animate });
  const at = (row: Element) => 40 * [...(row.parentElement?.children ?? [])].indexOf(row);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) { return { top: at(this) } as DOMRect; });
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  const Rail = ({ open, more = false }: { open: number; more?: boolean }) => (
    <div className="lens-ws-body">
      <div className="lens-ws-section-body">
        {[0, 1, 2].map((id) => <a key={id} className="lens-ws-entry" aria-current={id === open ? "page" : undefined}>{id}</a>)}
        {more ? <a className="lens-ws-entry">new</a> : null}
      </div>
      <RailGlide folded={false} />
    </div>
  );
  const view = render(<Rail open={2} />);
  await act(async () => view.rerender(<Rail open={0} />));
  expect(animate).toHaveBeenCalledOnce();
  expect(animate.mock.calls[0]![0]).toEqual([{ translate: "0 80px" }, { translate: "0 0" }]);
  await act(async () => view.rerender(<Rail open={0} more />));
  expect(animate).toHaveBeenCalledOnce();
  // Nothing is open for a moment: the next row has none before it to come from.
  await act(async () => view.rerender(<Rail open={9} more />));
  expect(cancel).toHaveBeenCalledOnce();
  await act(async () => view.rerender(<Rail open={1} more />));
  expect(animate).toHaveBeenCalledOnce();
  Reflect.deleteProperty(HTMLElement.prototype, "animate");
});
