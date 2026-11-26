// @vitest-environment jsdom
// Hand check 2026-11-25: "the animation is also stuttering". The cue animates
// only transform and opacity (compositor only, no layout or paint per frame),
// and a second open cancels the first.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cancelCue, drawCue } from "./actionBoardTicketCue";

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

afterEach(() => {
  cancelCue();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function setup() {
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
  const animations: { keyframes: Keyframe[]; cancel: ReturnType<typeof vi.fn> }[] = [];
  Element.prototype.animate = vi.fn(function (this: Element, keyframes: Keyframe[]) {
    const animation = { keyframes, cancel: vi.fn(), onfinish: null, oncancel: null } as unknown as Animation & { keyframes: Keyframe[]; cancel: ReturnType<typeof vi.fn> };
    animations.push(animation);
    return animation;
  }) as never;
  const row = document.createElement("div");
  row.getBoundingClientRect = () => rect(10, 300, 800, 40);
  const rail = document.createElement("div");
  rail.dataset.region = "right";
  rail.getBoundingClientRect = () => rect(900, 0, 400, 400);
  document.body.append(row, rail);
  return { frames, animations, row };
}

describe("the open cue", () => {
  it("animates only transform and opacity on one element sized once to the destination", () => {
    const { frames, animations, row } = setup();
    drawCue({ target: "rail", from: row, surfaceId: null } as never);
    frames.splice(0).forEach((frame) => frame(0));
    expect(animations).toHaveLength(1);
    const props = new Set(animations[0]!.keyframes.flatMap((frame) => Object.keys(frame).filter((key) => key !== "offset")));
    expect([...props].sort()).toEqual(["opacity", "transform"]);
    expect(animations[0]!.keyframes[0]!.transform).toBe("translate(-890px, 300px) scale(2, 0.1)");
    const ghost = document.querySelector<HTMLElement>(".lens-ticket-cue")!;
    expect([ghost.style.left, ghost.style.top, ghost.style.width, ghost.style.height]).toEqual(["900px", "0px", "400px", "400px"]);
  });

  it("cancels the cue in flight when another open starts", () => {
    const { frames, animations, row } = setup();
    drawCue({ target: "rail", from: row, surfaceId: null } as never);
    frames.splice(0).forEach((frame) => frame(0));
    drawCue({ target: "rail", from: row, surfaceId: null } as never);
    expect(animations[0]!.cancel).toHaveBeenCalled();
    frames.splice(0).forEach((frame) => frame(0));
    expect(document.querySelectorAll(".lens-ticket-cue")).toHaveLength(1);
  });
});
