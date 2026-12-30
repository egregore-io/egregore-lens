import { formOf, sheetsOf, turnOf, type FormName, type Point, type Sheet } from "./forms";

/** One look at a sculpture. `x` is where its middle stands, from 0 to 1; `y` moves it up or down in shares of the height. */
export type Sight = Readonly<{ form: FormName; at: number; turn: Point; zoom: number; x: number; y: number }>;
/** Five colours for the lines and two for the body, each part from 0 to 1. */
export type Inks = Readonly<{ lines: number[]; body: number[] }>;
type Place = Readonly<{ sight: Sight; t: number; width: number; height: number; scale: number; inks: Inks }>;

const VERTEX = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
uniform sampler2D sheet; uniform ivec2 grid; uniform mat3 turn; uniform vec4 fit; uniform vec2 size; uniform float thick; uniform int kind;
out float side, bright;
vec3 raw(int u, int v) { return turn * texelFetch(sheet, ivec2(clamp(v, 0, grid.y), clamp(u, 0, grid.x)), 0).xyz; }
vec2 onto(vec3 p) { return vec2(p.x, -p.y) * 4.6 / (4.6 + p.z) * fit.xy + fit.zw; }
void main() {
  int v = gl_VertexID / 2, odd = gl_VertexID % 2, u = gl_InstanceID + (kind == 0 ? odd : 0);
  vec3 p = raw(u, v), n = cross(raw(u + 1, v) - raw(u - 1, v), raw(u, v + 1) - raw(u, v - 1));
  n /= max(length(n), 1e-9);
  float one = abs(dot(n, vec3(.52, .62, .58))), two = abs(dot(n, vec3(.72, .3, -.62)));
  bright = kind == 0 ? one * one : kind == 1 ? .3 + .78 * pow(one, 2.2) + .42 * pow(two, 5.) - max(0., p.z) * .24 : .62 - p.z * .38;
  vec2 spot = onto(p);
  side = 0.;
  if (kind > 0) {
    vec2 along = (onto(raw(u, v + 1)) - onto(raw(u, v - 1))) * size;
    along = length(along) > 1e-5 ? normalize(along) : vec2(1., 0.);
    side = float(odd * 2 - 1);
    spot += vec2(-along.y, along.x) * side * (thick + 1.) / size;
  }
  gl_Position = vec4(spot, p.z * .3 - (kind > 0 ? .036 : 0.), 1.);
}`;
const FRAGMENT = `#version 300 es
precision highp float; precision highp int; in float side, bright; uniform vec3 ink[5], body[2]; uniform float thick; uniform int kind; out vec4 o;
void main() {
  if (kind == 0) { o = vec4(mix(body[0], body[1], clamp(bright, 0., 1.)), 1.); return; }
  float p = clamp(bright, 0., 1.) * 4., reach = (thick + 1.) * .5, cover = clamp(reach * (1. - abs(side)), 0., 1.) * min(1., thick);
  vec3 c = mix(mix(mix(mix(ink[0], ink[1], clamp(p, 0., 1.)), ink[2], clamp(p - 1., 0., 1.)), ink[3], clamp(p - 2., 0., 1.)), ink[4], clamp(p - 3., 0., 1.));
  o = vec4(c * cover, cover);
}`;

/** Of the lines, in points. */
const THICK = .75;
const sizeOf = ({ sight, width, height }: Place) => Math.min(height / 2.55, width / 3.45) * formOf(sight.form).size * 1.08 * sight.zoom;
const upOf = ({ sight }: Place) => (formOf(sight.form).up ?? 0) + sight.y;

/** Draws on the graphics card, on one surface for all pictures, and copies the result into the picture. */
function cardPen() {
  const surface = document.createElement("canvas");
  const gl = surface.getContext("webgl2", { antialias: true, premultipliedAlpha: true, powerPreference: "low-power" });
  const linked = gl?.createProgram();
  if (!gl || !linked) return null;
  const release = () => gl.getExtension("WEBGL_lose_context")?.loseContext();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(linked, shader);
  }
  gl.linkProgram(linked);
  if (!gl.getProgramParameter(linked, gl.LINK_STATUS)) {
    release();
    return null;
  }
  gl.useProgram(linked);
  gl.bindVertexArray(gl.createVertexArray());
  gl.enable(gl.DEPTH_TEST);
  gl.enable(gl.SCISSOR_TEST);
  gl.enable(gl.POLYGON_OFFSET_FILL);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.clearColor(0, 0, 0, 0);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  const at = Object.fromEntries(["grid", "turn", "fit", "size", "thick", "kind", "ink", "body"].map(name => [name, gl.getUniformLocation(linked, name)]));
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const byProcessor = /swiftshader|llvmpipe|softpipe|software|basic render/i.test(String(gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)));
  /** Sheets that stay as they are, or are drawn again and again, by form and number of lines. */
  const kept = new Map<string, { t: number; sheets: { texture: WebGLTexture; lines: number; parts: number }[] }>();

  function load(name: FormName, t: number, height: number) {
    const key = `${name} ${height < 70 ? 0 : height < 130 ? 1 : height < 230 ? 2 : height > 400 ? 4 : 3}`, had = kept.get(key);
    if (had && (had.t === t || formOf(name).stiff)) return had.sheets;
    const sheets = sheetsOf(name, t, height).map(({ lines, parts, points }, i) => {
      const texture = had?.sheets[i].texture ?? gl!.createTexture()!;
      gl!.bindTexture(gl!.TEXTURE_2D, texture);
      if (had) gl!.texSubImage2D(gl!.TEXTURE_2D, 0, 0, 0, parts + 1, lines, gl!.RGB, gl!.FLOAT, points);
      else {
        gl!.texStorage2D(gl!.TEXTURE_2D, 1, gl!.RGB32F, parts + 1, lines);
        gl!.texSubImage2D(gl!.TEXTURE_2D, 0, 0, 0, parts + 1, lines, gl!.RGB, gl!.FLOAT, points);
        for (const side of [gl!.TEXTURE_MIN_FILTER, gl!.TEXTURE_MAG_FILTER]) gl!.texParameteri(gl!.TEXTURE_2D, side, gl!.NEAREST);
      }
      return { texture, lines, parts };
    });
    kept.set(key, { t, sheets });
    return sheets;
  }

  return {
    byProcessor,
    release,
    lost: () => gl.isContextLost(),
    draw(to: CanvasRenderingContext2D, place: Place) {
      const { sight, t, width, height, scale, inks } = place, w = to.canvas.width, h = to.canvas.height, size = sizeOf(place);
      if (surface.width < w || surface.height < h) {
        surface.width = Math.max(surface.width, w);
        surface.height = Math.max(surface.height, h);
      }
      const sheets = load(sight.form, t, height), low = surface.height - h;
      gl.viewport(0, low, w, h);
      gl.scissor(0, low, w, h);
      gl.depthMask(true);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.uniformMatrix3fv(at.turn, false, turnOf(sight.form, t, sight.turn));
      gl.uniform4f(at.fit, size / (width / 2), size / (height / 2), sight.x * 2 - 1, upOf(place) * 2);
      gl.uniform2f(at.size, w, h);
      gl.uniform1f(at.thick, THICK * scale);
      gl.uniform3fv(at.ink, inks.lines);
      gl.uniform3fv(at.body, inks.body);
      const pass = (kind: number, { texture, lines, parts }: (typeof sheets)[number]) => {
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.uniform2i(at.grid, lines - 1, parts);
        gl.uniform1i(at.kind, kind);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (parts + 1) * 2, kind ? lines : lines - 1);
      };
      gl.disable(gl.BLEND);
      gl.polygonOffset(1.5, 4);
      pass(0, sheets[0]);
      gl.enable(gl.BLEND);
      gl.depthMask(false);
      gl.polygonOffset(0, 0);
      pass(1, sheets[0]);
      if (sheets[1]) pass(2, sheets[1]);
      to.clearRect(0, 0, w, h);
      to.drawImage(surface, 0, 0, w, h, 0, 0, w, h);
    },
  };
}

/** Without the graphics card: the same sculpture once, its parts painted from the far to the near ones. */
function drawByHand(to: CanvasRenderingContext2D, place: Place) {
  const { sight, t, width, height, scale, inks } = place, size = sizeOf(place) * scale, turn = turnOf(sight.form, t, sight.turn);
  const colour = (all: number[], share: number) => {
    const p = Math.max(0, Math.min(.999, share)) * (all.length / 3 - 1), i = Math.floor(p) * 3;
    return `rgb(${[0, 1, 2].map(k => Math.round(255 * (all[i + k] + (all[i + k + 3] - all[i + k]) * (p % 1)))).join(" ")})`; // lens-style-allow: mixed from the inks of the theme
  };
  const parts: { far: number; path: Path2D; line: Path2D; body?: string; ink: string }[] = [];
  sheetsOf(sight.form, t, Math.min(height, 400)).forEach((sheet: Sheet, loose) => {
    const turned = (u: number, v: number) => {
      const [x, y, z] = sheet.points.subarray((u * (sheet.parts + 1) + v) * 3);
      return [0, 1, 2].map(i => turn[i] * x + turn[i + 3] * y + turn[i + 6] * z);
    };
    const onto = ([x, y, z]: number[]) => {
      const s = 4.6 / (4.6 + z) * size;
      return [sight.x * width * scale + x * s, (.5 - upOf(place)) * height * scale + y * s] as const;
    };
    for (let u = 0; u < sheet.lines - (loose ? 0 : 1); u++) for (let v = 0; v < sheet.parts; v++) {
      const a = turned(u, v), b = turned(u, v + 1), line = new Path2D(), path = new Path2D();
      line.moveTo(...onto(a));
      line.lineTo(...onto(b));
      if (loose) { parts.push({ far: a[2], path, line, ink: colour(inks.lines, .62 - a[2] * .38) }); continue; }
      const c = turned(u + 1, v), d = turned(u + 1, v + 1), p = c.map((k, i) => k - a[i]), q = b.map((k, i) => k - a[i]);
      const n = [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]], long = Math.hypot(...n) || 1;
      const one = Math.abs(.52 * n[0] + .62 * n[1] + .58 * n[2]) / long, two = Math.abs(.72 * n[0] + .3 * n[1] - .62 * n[2]) / long;
      for (const corner of [a, b, d, c]) path.lineTo(...onto(corner));
      parts.push({ far: (a[2] + b[2] + c[2] + d[2]) / 4, path, line, body: colour(inks.body, one * one), ink: colour(inks.lines, .3 + .78 * one ** 2.2 + .42 * two ** 5 - Math.max(0, a[2]) * .24) });
    }
  });
  to.clearRect(0, 0, to.canvas.width, to.canvas.height);
  to.lineWidth = THICK * scale;
  for (const { path, line, body, ink } of parts.sort((a, b) => b.far - a.far)) {
    if (body) {
      to.fillStyle = body;
      to.fill(path);
    }
    to.strokeStyle = ink;
    to.stroke(line);
  }
}

let pen: ReturnType<typeof cardPen> | undefined;
/** Whether the card draws, and may therefore draw again and again. */
export function canMove(): boolean {
  if (pen?.lost()) pen = undefined;
  if (pen === undefined) pen = cardPen();
  return !!pen && !pen.byProcessor;
}
/** Says whether it may be asked again for the next moment. */
export function draw(to: CanvasRenderingContext2D, place: Place): boolean {
  const again = canMove();
  if (pen) pen.draw(to, place);
  else drawByHand(to, place);
  return again;
}
/** Gives the card back when no picture is left. */
export function putAway() {
  pen?.release();
  pen = undefined;
}
