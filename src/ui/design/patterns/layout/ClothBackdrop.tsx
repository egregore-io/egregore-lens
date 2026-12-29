import { useEffect, useRef } from "react";
import "./clothBackdrop.css";

const LINES = 96;
const COLUMNS = 220;
const FOLLOWERS = 3;
/** At rest it moves too slowly for anyone to see every frame, so only every third is drawn. */
const FRAMES_AT_REST = 3;
/** So many seconds after the last change or movement of the pointer it comes to a stand. */
const SECONDS_UNTIL_STILL = 10;

/** middle, lean, long wave, its length, short wave, its length, width, turns, where it folds */
type Fold = readonly number[];
const FIRST_FOLD: Fold = [.27, -.16, .085, 5.4, .020, 8.5, .46, 5.2, .70];

/** How a cloth moves. One behind text goes on for as long as somebody looks, but only drifts, and its folds are near each other. */
type Pace = Readonly<{ follow: number; drift: number; stream: number; light: number; apart: number; rests: boolean }>;
const LIVELY: Pace = { follow: 3.1, drift: .35, stream: 5.5, light: 1, apart: 1, rests: true };
const CALM: Pace = { follow: 1.7, drift: .24, stream: 1.1, light: .35, apart: .4, rests: false };
/** Where the cloth is tinted it wears the colours the theme has for code, from left to right. */
const WASH = ["number", "keyword", "property", "string", "function"];
export type ClothMood = Readonly<{ calm?: boolean; tinted?: boolean }>;

/** The same name always gives the same fold; no name gives the one a place starts with. */
export function foldOf(name: string): Fold {
  if (!name) return FIRST_FOLD;
  const n = [...name].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 9973, 7);
  const r = (k: number) => ((n * (k * 37 + 11)) % 997) / 997;
  return [.22 + .14 * r(1), -.30 + .50 * r(2), .055 + .085 * r(3), 4.4 + 1.6 * r(4), .012 + .022 * r(5),
    7.6 + 1.8 * r(6), .38 + .20 * r(7), 4.5 + 1.5 * r(8), .56 + .30 * r(9)];
}

const VERTEX = `#version 300 es
precision highp float; uniform vec2 size; uniform float f[9]; uniform float flow, thick; uniform vec2 light; out float side, bright, lit;
vec2 at(float x, float v) {
  float u = v - .5, turn = f[7] * (x - f[8]) + 1.5708 + .10 * sin(flow * .31 + x * 2.);
  float y = f[0] + f[1] * (x - .5) + f[2] * sin(f[3] * x + .3 + flow * .23) + f[4] * sin(f[5] * x - flow * .37 + 1.4 * u) + u * f[6] * cos(turn);
  return vec2(x * 1.12 - .06 + u * .05 * sin(turn), y) * size;
}
void main() {
  float x = float(gl_VertexID / 2) / ${COLUMNS.toFixed(1)}, v = float(gl_InstanceID) / ${(LINES - 1).toFixed(1)}, e = .002;
  side = float(gl_VertexID % 2) * 2. - 1.;
  vec2 p = at(x, v), d = normalize(at(x + e, v) - at(x - e, v));
  p += vec2(-d.y, d.x) * side * (thick * .5 + 1.);
  float turn = f[7] * (x - f[8]) + 1.5708, a = cos(turn - .75);
  lit = exp(-pow((x - light.x) / .34, 2.)) * light.y;
  bright = (.070 + .33 * pow(v, 1.6)) * (.26 + .74 * a * a);
  gl_Position = vec4(p / size * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
}`;
const FRAGMENT = `#version 300 es
precision highp float; in float side, bright, lit; uniform vec2 size; uniform float px, thick, small; uniform vec3 ink, wash[5]; uniform float tint; out vec4 o;
void main() {
  float reach = thick * .5 + 1., cover = clamp(reach - abs(side) * reach, 0., 1.);
  vec2 p = vec2(gl_FragCoord.x / px / size.x, 1. - gl_FragCoord.y / px / size.y);
  float across = mix(mix(.10, .22, small), 1., smoothstep(.05, .74, p.x)), down = mix(1., .16, smoothstep(.22, .72, p.y));
  float a = min(1., bright * (1. + 1.5 * lit)) * cover * across * down * mix(1., .75, small);
  float at = clamp((p.x - .2) / .75, 0., 1.) * 4.;
  vec3 c = mix(mix(mix(mix(wash[0], wash[1], clamp(at, 0., 1.)), wash[2], clamp(at - 1., 0., 1.)), wash[3], clamp(at - 2., 0., 1.)), wash[4], clamp(at - 3., 0., 1.));
  o = vec4(mix(ink, c, tint) * a, a);
}`;

/** Without a graphics card the cloth would keep several cores busy. The browser's own caveat flag does not say so. */
function drawnByProcessor(gl: WebGL2RenderingContext) {
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  return /swiftshader|llvmpipe|softpipe|software|basic render/i.test(String(gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER)));
}

function program(gl: WebGL2RenderingContext) {
  const linked = gl.createProgram();
  if (!linked) return null;
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(linked, shader);
  }
  gl.linkProgram(linked);
  if (!gl.getProgramParameter(linked, gl.LINK_STATUS)) return null;
  gl.useProgram(linked);
  gl.bindVertexArray(gl.createVertexArray());
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  gl.clearColor(0, 0, 0, 0);
  return (name: string) => gl.getUniformLocation(linked, name);
}

/**
 * The cloth of one place. Nothing in it jumps: a fold is reached through three
 * soft followers in a row, so its speed is smooth too. At rest it all but
 * stands; another fold lets it stream for a moment, and light passes through.
 * Left alone it slows down until it stands, and then nothing runs any more.
 */
function hang(box: HTMLElement, first: string, mood: ClothMood = {}) {
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { alpha: true, antialias: false, premultipliedAlpha: true, powerPreference: "low-power" });
  const uniform = gl && !drawnByProcessor(gl) && program(gl);
  if (!gl || !uniform) {
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
    return null;
  }
  box.append(canvas);
  const at = Object.fromEntries(["size", "f", "flow", "thick", "light", "px", "small", "ink", "wash", "tint"].map(name => [name, uniform(name)]));
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  let pace = mood.calm ? CALM : LIVELY;
  const fit = (name: string): Fold => foldOf(name).map((value, i) => FIRST_FOLD[i] + (value - FIRST_FOLD[i]) * pace.apart);
  let goal = fit(first);
  let tint = mood.tinted ? 1 : 0, tintGoal = tint;
  let chain = Array.from({ length: FOLLOWERS }, () => [...goal]);
  let flow = 0, surge = 0, rush = 0, lightAt = 9, lightOn = 0, lightGoal = 0;
  let frame = 0, last = 0, beat = 1 / 60, undrawn = 0, quiet = 0, breath = 1, seen = true, lost = false;

  function draw() {
    const { clientWidth: w, clientHeight: h } = box;
    if (!w || !h || lost) return;
    const k = Math.min(2, window.devicePixelRatio || 1);
    const width = Math.round(w * k), height = Math.round(h * k);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      gl!.viewport(0, 0, width, height);
    }
    gl!.uniform2f(at.size, w, h);
    gl!.uniform1fv(at.f, chain[FOLLOWERS - 1]);
    gl!.uniform1f(at.flow, flow);
    gl!.uniform1f(at.thick, .8);
    gl!.uniform2f(at.light, lightAt, lightOn * pace.light);
    gl!.uniform1f(at.tint, tint);
    gl!.uniform1f(at.px, k);
    gl!.uniform1f(at.small, w < 640 ? 1 : 0);
    gl!.clear(gl!.COLOR_BUFFER_BIT);
    gl!.drawArraysInstanced(gl!.TRIANGLE_STRIP, 0, (COLUMNS + 1) * 2, LINES);
  }
  function step(dt: number) {
    const near = 1 - Math.exp(-dt * pace.follow);
    chain.forEach((link, i) => {
      const ahead = i ? chain[i - 1] : goal;
      for (let j = 0; j < link.length; j++) link[j] += (ahead[j] - link[j]) * near;
    });
    rush *= Math.exp(-dt * 1.5);
    surge += (rush - surge) * (1 - Math.exp(-dt * 3.5));
    breath += (Number(!pace.rests || quiet < SECONDS_UNTIL_STILL) - breath) * (1 - Math.exp(-dt * 1.2));
    flow += dt * (pace.drift * breath + pace.stream * surge);
    tint += (tintGoal - tint) * (1 - Math.exp(-dt * 2.4));
    lightAt += dt * .62;
    if (lightAt >= 1.25) lightGoal = 0;
    lightOn += (lightGoal - lightOn) * (1 - Math.exp(-dt * 3));
  }
  const resting = () => rush < .01 && surge < .01 && lightOn < .01 && Math.abs(tintGoal - tint) < .01
    && chain[FOLLOWERS - 1].every((value, j) => Math.abs(goal[j] - value) < .001);
  function run(now: number) {
    const real = Math.min(.05, Math.max(.001, (now - last) / 1000));
    last = now;
    quiet += real;
    beat += (real - beat) * .12;
    // The movement goes on in every frame, drawn or not: the way it moves never changes.
    step(beat);
    undrawn += 1;
    if (undrawn >= FRAMES_AT_REST || !resting()) {
      undrawn = 0;
      draw();
    }
    const stands = pace.rests && quiet > SECONDS_UNTIL_STILL && breath < .01 && resting();
    frame = stands ? 0 : requestAnimationFrame(run);
  }
  /** Somebody is here: it moves on from where it stands, as softly as it stopped. */
  function wake() {
    quiet = 0;
    if (frame || lost || !seen || document.hidden || calm.matches) return;
    last = performance.now();
    frame = requestAnimationFrame(run);
  }
  function passBy({ clientX: x, clientY: y }: PointerEvent) {
    const { left, right, top, bottom } = box.getBoundingClientRect();
    if (x >= left && x < right && y >= top && y < bottom) wake();
  }
  /** Draws now, and goes on only while somebody can see it move. */
  function refresh() {
    cancelAnimationFrame(frame);
    frame = 0;
    if (lost || !seen || document.hidden) return;
    if (calm.matches) {
      chain = chain.map(() => [...goal]);
      lightOn = lightGoal = rush = surge = 0;
      tint = tintGoal;
    }
    draw();
    wake();
  }
  function takeInk() {
    const [r, g, b] = getComputedStyle(box).color.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0];
    gl!.uniform3f(at.ink, r / 255, g / 255, b / 255);
    const probe = document.createElement("i");
    box.append(probe);
    gl!.uniform3fv(at.wash, WASH.flatMap(name => {
      probe.style.color = `var(--lens-syntax-${name})`;
      return (getComputedStyle(probe).color.match(/[\d.]+/g)?.slice(0, 3).map(Number) ?? [r, g, b]).map(part => part / 255);
    }));
    probe.remove();
    refresh();
  }
  const sizes = new ResizeObserver(draw);
  const sight = new IntersectionObserver(entries => { seen = entries[entries.length - 1].isIntersecting; refresh(); });
  const theme = new MutationObserver(takeInk);
  function lose() {
    lost = true;
    cancelAnimationFrame(frame);
    canvas.remove();
  }
  function attach(target: HTMLElement) {
    box = target;
    sizes.observe(box);
    sight.observe(box);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-lens-theme"] });
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("pointermove", passBy, { passive: true });
    calm.addEventListener("change", refresh);
    takeInk();
  }
  function detach() {
    cancelAnimationFrame(frame);
    frame = 0;
    sizes.disconnect();
    sight.disconnect();
    theme.disconnect();
    document.removeEventListener("visibilitychange", refresh);
    window.removeEventListener("pointermove", passBy);
    calm.removeEventListener("change", refresh);
  }
  canvas.addEventListener("webglcontextlost", lose);
  attach(box);

  return {
    fold(name: string) {
      goal = fit(name);
      rush = Math.min(1.25, rush + 1);
      if (lightOn < .15) lightAt = -.35;
      lightGoal = 1;
      if (calm.matches) refresh();
      else wake();
    },
    /** Another place may want it calmer, or in colour. */
    feel(next: ClothMood) {
      pace = next.calm ? CALM : LIVELY;
      tintGoal = next.tinted ? 1 : 0;
      if (calm.matches) refresh();
      else wake();
    },
    pause() {
      detach();
    },
    resume(nextBox: HTMLElement) {
      if (lost) return false;
      attach(nextBox);
      return true;
    },
    isLost() {
      return lost;
    },
    remove() {
      lose();
      detach();
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}

/**
 * One cloth of lines behind a place. It takes a name and draws that name's
 * fold; another name lets it stream there. Keep it mounted across pages.
 * Decoration only: where it cannot be drawn there is nothing.
 */
type Hung = { host: HTMLElement; cloth: NonNullable<ReturnType<typeof hang>>; fold: string };
/** The cloth of a page that was left. Making its drawing area and its program takes longer than changing the page, so it is hung up again. */
let folded: Hung | null = null;

/** Test helper: release any kept off-screen cloth so tests start from a clean WebGL slot. */
export function releaseKeptCloth(): void {
  const left = folded;
  folded = null;
  left?.cloth.remove();
}

function hangUp(box: HTMLElement, fold: string, mood: ClothMood): Hung | null {
  const again = folded;
  folded = null;
  if (again && !again.cloth.isLost() && again.host.firstElementChild) {
    box.append(again.host);
    again.cloth.feel(mood);
    if (again.fold !== fold) again.cloth.fold(fold);
    if (again.cloth.resume(box)) return { ...again, fold };
  }
  again?.cloth.remove();
  const host = document.createElement("div");
  host.className = "lens-cloth-host";
  box.append(host);
  const cloth = hang(host, fold, mood);
  if (cloth) return { host, cloth, fold };
  host.remove();
  return null;
}

/** When the page stands and nothing else is to be done; a cloth that is kept is there at once. */
function whenCalm(run: () => void): () => void {
  if (folded || typeof requestIdleCallback !== "function") {
    run();
    return () => {};
  }
  const asked = requestIdleCallback(run, { timeout: 1200 });
  return () => cancelIdleCallback(asked);
}

export function ClothBackdrop({ fold = "", calm, tinted }: { fold?: string } & ClothMood) {
  const box = useRef<HTMLDivElement>(null);
  const hung = useRef<Hung | null>(null);
  const shown = useRef(fold);
  const mood = useRef<ClothMood>({ calm, tinted });
  useEffect(() => {
    const forget = whenCalm(() => { hung.current = hangUp(box.current!, shown.current, mood.current); });
    return () => {
      forget();
      const left = hung.current;
      hung.current = null;
      if (!left) return;
      left.cloth.pause();
      left.host.remove();
      if (left.cloth.isLost() || folded) left.cloth.remove();
      else folded = { ...left, fold: shown.current };
    };
  }, []);
  useEffect(() => {
    if (shown.current === fold) return;
    shown.current = fold;
    hung.current?.cloth.fold(fold);
  }, [fold]);
  useEffect(() => {
    if (mood.current.calm === calm && mood.current.tinted === tinted) return;
    mood.current = { calm, tinted };
    hung.current?.cloth.feel(mood.current);
  }, [calm, tinted]);
  return <div ref={box} className="lens-cloth" aria-hidden="true" />;
}
