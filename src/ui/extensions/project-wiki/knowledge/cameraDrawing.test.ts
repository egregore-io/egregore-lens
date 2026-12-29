// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCamera, type Camera } from "./cameraDrawing";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** A pen that takes every stroke and only counts them. */
function pen() {
  let strokes = 0;
  const made = { addColorStop() {} };
  const ink = new Proxy({} as Record<string, unknown>, {
    get: (own, name) => name in own ? own[name as string] : name === "measureText" ? () => ({ width: 9 }) : name === "getImageData" ? (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) })
      : String(name).startsWith("create") ? () => made : (name === "stroke" ? () => { strokes += 1; } : () => {}),
    set: (own, name, value) => { own[name as string] = value; return true; },
  });
  return { ink, strokes: () => strokes };
}

describe("the way into the camera", () => {
  it("is drawn at every chapter, on the way there, on the way back, and while one goes into a page", () => {
    const { ink, strokes } = pen();
    let next: FrameRequestCallback | null = null, time = 0;
    vi.stubGlobal("requestAnimationFrame", (draw: FrameRequestCallback) => { next = draw; return 1; });
    vi.stubGlobal("cancelAnimationFrame", () => { next = null; });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ink as never);
    const view = document.createElement("canvas");
    view.getBoundingClientRect = () => ({ width: 1600, height: 900 }) as DOMRect;
    const camera: Camera = { goal: 0, pointer: { x: 0, y: 0 }, still: false };
    const stop = runCamera(view, camera, { front: "a", iris: "b", lens: "c", nexus: "d", mount: "e", plugins: ["f"] });
    for (const [goal, leaving] of [[0, false], [1, false], [2, false], [5, false], [6, false], [0, false], [3, true]] as const) {
      Object.assign(camera, { goal, leaving });
      for (let frame = 0; frame < 90; frame += 1) {
        const before = strokes(), draw = next!;
        next = null;
        draw(time += 33);
        expect(next, `it goes on after a picture at ${goal}`).not.toBeNull();
        if (frame % 2 === 0 && frame < 20) expect(strokes()).toBeGreaterThan(before);
      }
    }
    stop();
  });
});
