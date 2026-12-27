import stamp from "../../../../plugins/lens.nexus/ui/components/lens-mark-stamped.svg?raw";
import byline from "./cameraByline.svg?raw";

function paths(svg: string) {
  return Array.from(new DOMParser().parseFromString(svg, "image/svg+xml").querySelectorAll("path"));
}

function readShapes() {
  const [mark, word] = paths(stamp);
  const ring = new Path2D();
  ring.addPath(new Path2D(mark.getAttribute("d")!), new DOMMatrix().translate(-70.27, -142.67).scale(8.3333));
  const by = new Path2D();
  const name = new Path2D();
  for (const path of paths(byline)) {
    const [x, y = 0] = path.getAttribute("transform")?.match(/-?[\d.]+/g)?.map(Number) ?? [0];
    const shape = path.closest('[fill="none"]') ? by : name;
    shape.addPath(new Path2D(path.getAttribute("d")!), new DOMMatrix().translate(x, y));
  }
  const line = new Path2D();
  line.addPath(by);
  line.addPath(name);
  return { ring, by, name, line, word: new Path2D(word.getAttribute("d")!) };
}

let shapes: ReturnType<typeof readShapes> | undefined;

// Resolve the theme and construct the artwork before the shutter. All positions
// below remain fractional until the canvas rasterizes the transformed paths.
export function lettering(ctx: CanvasRenderingContext2D, style: CSSStyleDeclaration, pale: boolean) {
  const { ring, by, name, line, word } = shapes ??= readShapes();
  const ink = style.color;
  const rim = style.getPropertyValue("--camera-rim");
  const shadow = style.getPropertyValue("--camera-shadow");
  const light = style.getPropertyValue("--camera-flash");
  function metal(top: number, bottom: number) {
    const paint = ctx.createLinearGradient(0, top, 0, bottom);
    paint.addColorStop(0, style.getPropertyValue("--camera-top"));
    paint.addColorStop(1, style.getPropertyValue("--camera-bottom"));
    return paint;
  }
  const ringFill = metal(-126, 674);
  const wordFill = metal(0, 548);

  return (x: number, y: number, height: number, named: number, bylineOpacity: number,
    edge: number, highlight: number, opacity: number) => {
    const z = height / 800;
    const lineScale = height * 4.625 * .75058 / 2777;
    // Clear just the contours. A rectangular mask cuts a band through the rosette.
    function cut(shape: Path2D, scale: number, alpha: number, thickness = 0) {
      ctx.save();
      ctx.globalCompositeOperation = "destination-out";
      ctx.strokeStyle = ctx.fillStyle = "black";
      ctx.lineJoin = ctx.lineCap = "round";
      for (const [gap, strength] of [[.075, .3], [.05, .45], [.025, .8]]) {
        ctx.globalAlpha = alpha * strength;
        ctx.lineWidth = 2 * gap * height / scale + thickness;
        ctx.stroke(shape);
      }
      ctx.globalAlpha = alpha;
      ctx.fill(shape);
      ctx.restore();
    }
    function layer(offset: number, alpha: number, fill?: string) {
      if (alpha <= .004) return;
      ctx.save();
      ctx.translate(0, offset);
      ctx.globalAlpha = alpha * opacity;
      ctx.fillStyle = fill ?? ringFill;
      ctx.fill(ring, "evenodd");
      if (named) {
        ctx.globalAlpha *= named;
        ctx.fillStyle = fill ?? wordFill;
        ctx.fill(word);
      }
      ctx.restore();
    }

    ctx.save();
    ctx.translate(x, y + 126 * z);
    ctx.scale(z, z);
    cut(ring, z, 1);
    if (named) cut(word, z, named);
    layer(pale ? 17 : 31, pale ? .95 : 1, rim);
    layer(pale ? -17 : -31, pale ? 1 : edge, shadow);
    layer(0, 1);
    if (!pale) layer(0, .95 * highlight, light);
    ctx.restore();

    if (bylineOpacity > .004) {
      ctx.save();
      ctx.translate(x + height * 4.625 * .2494, y + height * 1.09);
      ctx.scale(lineScale, lineScale);
      cut(line, lineScale, bylineOpacity, 22);
      ctx.fillStyle = ctx.strokeStyle = ink;
      ctx.globalAlpha = opacity * .74 * bylineOpacity;
      ctx.fill(name, "evenodd");
      ctx.lineWidth = 22.14;
      ctx.globalAlpha = opacity * .53 * bylineOpacity;
      ctx.stroke(by);
      ctx.restore();
    }
  };
}
