/** The way into a lens, drawn in lines: a row of parts along one axis, each a plate with an opening one looks through. */
export type Camera = { goal: number; pointer: { x: number; y: number }; still: boolean; /** Somebody opens the page of this part: one goes on into it. */ leaving?: boolean };
const GAP = 1000, STAND = 690, TAU = Math.PI * 2;
const mix = (a: number[], b: number[], share: number) => `rgb(${a.map((value, at) => Math.round(value + (b[at] - value) * share)).join(",")})`; // lens-style-allow: mixed from two tokens for the canvas.
const smooth = (value: number) => { const t = Math.max(0, Math.min(1, value)); return t * t * (3 - 2 * t); };

export function runCamera(view: HTMLCanvasElement, camera: Camera, names: { front: string; iris: string; lens: string; nexus: string; mount: string; plugins: readonly string[] }) {
  const ink = view.getContext("2d")!, probe = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const rgb = (css: string) => { probe.clearRect(0, 0, 1, 1); probe.fillStyle = css; probe.fillRect(0, 0, 1, 1); return [...probe.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const before = document.createElement("canvas");
  // What arrives on the sensor: a phone beside a computer, as points of light.
  const picture = document.createElement("canvas"); picture.width = 66; picture.height = 44;
  const paint = picture.getContext("2d", { willReadFrequently: true })!;
  paint.strokeStyle = paint.fillStyle = "white"; paint.lineWidth = 2;
  paint.strokeRect(9, 11, 30, 19); paint.fillRect(5, 32, 38, 2); paint.strokeRect(48, 10, 11, 22); paint.fillRect(14, 16, 14, 1); paint.fillRect(14, 19, 19, 1); paint.fillRect(14, 22, 9, 1); paint.fillRect(51, 15, 5, 1); paint.fillRect(51, 18, 4, 1);
  const lit = paint.getImageData(0, 0, 66, 44).data;
  const start = camera.goal === 0 ? -1 : Math.min(5, camera.goal);
  // One comes a little out of the depth at the beginning.
  let u = camera.still ? start : start + .3, speed = 0, at = Math.max(0, u), high = Math.max(0, -u), out = camera.goal > 5 ? 1 : 0, outSpeed = 0, swayX = 0, swayY = 0, frame = 0, last = performance.now(), ground = [0, 0, 0], light = [255, 255, 255], coloursAt = -1e9, font = "sans-serif", quiet = 0, skipped = false;

  const draw = (time: number) => {
    // While one only looks, every second frame is enough.
    if (quiet > 30 && (skipped = !skipped)) { frame = requestAnimationFrame(draw); return; }
    const passed = Math.min(60, time - last); last = time;
    const box = view.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio), W = box.width, H = box.height;
    if (!W || !H) { frame = requestAnimationFrame(draw); return; }
    if (view.width !== Math.round(W * dpr) || view.height !== Math.round(H * dpr)) { view.width = Math.round(W * dpr); view.height = Math.round(H * dpr); }
    if (time - coloursAt > 400) { const style = getComputedStyle(view); ground = rgb(style.backgroundColor); light = rgb(style.color); font = style.fontFamily; coloursAt = time; }
    const beat = camera.still ? 0 : time / 1000;
    // One coordinate for the whole flight: -1 is high above the camera, 0 before the glass, 1 to 5 the parts inside. It starts and ends softly and never stops on the way.
    const leaves = Boolean(camera.leaving), goal = camera.goal === 0 ? (leaves ? .75 : -1) : camera.goal > 5 ? u : camera.goal + (leaves ? .86 : 0), pull = leaves ? 5.2 : 3.2;
    if (camera.still) { u = goal; out = camera.goal > 5 ? 1 : 0; speed = outSpeed = 0; }
    else for (let part = 0; part < 4; part += 1) {
      const h = passed / 4000, far = camera.goal > 5 ? 1 : 0;
      speed += (pull * pull * Math.max(-1.6, Math.min(1.6, goal - u)) - 2 * pull * speed) * h; u += speed * h;
      outSpeed += (9.6 * (far - out) - 6.2 * outSpeed) * h; out += outSpeed * h;
    }
    at = Math.max(0, Math.min(6, u)); high = Math.max(0, Math.min(1.2, -u));
    const moving = Math.abs(speed) > .004 || Math.abs(outSpeed) > .004 || Math.hypot(camera.pointer.x - swayX, camera.pointer.y - swayY) > .3;
    quiet = moving ? 0 : quiet + 1;
    const away = smooth(out);
    swayX += (camera.pointer.x + Math.sin(beat * .31) * .16 - swayX) * (1 - Math.exp(-passed / 260));
    swayY += (camera.pointer.y + Math.cos(beat * .27) * .16 - swayY) * (1 - Math.exp(-passed / 260));
    const eye = (at * GAP - STAND) * (1 - away) - (W < 900 ? 4300 : 2230) * away, focal = H * .9, narrow = W < 900, midX = W * (narrow ? .5 - .2 * away : .6 - .085 * away), midY = H * (narrow ? .36 : .47), turn = beat * .02 + at * .42;
    /** A depth on the axis as it is seen from here. */
    const seen = (z: number) => { const d = z - eye; return { d, k: focal / Math.max(1, d), x: midX + swayX * (d - STAND) * .1 * focal / Math.max(60, d), y: midY + swayY * (d - STAND) * .1 * focal / Math.max(60, d) }; };
    const line = (share: number, wide = 1) => { ink.strokeStyle = mix(ground, light, share); ink.lineWidth = wide; };
    ink.setTransform(dpr, 0, 0, dpr, 0, 0);
    ink.globalAlpha = 1;
    ink.fillStyle = mix(ground, light, 0); ink.fillRect(0, 0, W, H);

    const circle = (s: { x: number; y: number; k: number }, r: number) => { ink.beginPath(); ink.arc(s.x, s.y, r * s.k, 0, TAU); ink.stroke(); };
    const ticks = (s: { x: number; y: number; k: number }, count: number, from: number, to: number, spin: number, every = 0, longer = 0) => {
      ink.beginPath();
      for (let index = 0; index < count; index += 1) {
        const a = index / count * TAU + spin, r = every && index % every === 0 ? to + longer : to, c = Math.cos(a), n = Math.sin(a);
        ink.moveTo(s.x + c * from * s.k, s.y + n * from * s.k); ink.lineTo(s.x + c * r * s.k, s.y + n * r * s.k);
      }
      ink.stroke();
    };
    const words = (s: { x: number; y: number; k: number }, text: string, r: number, size: number, begin: number, share: number, weight = 450) => {
      const px = size * s.k;
      if (px < 5 || px > 150) return;
      ink.fillStyle = mix(ground, light, share); ink.font = `${weight} ${px}px ${font}`; ink.textAlign = "center"; ink.textBaseline = "middle";
      let a = begin;
      for (const letter of text) {
        const wide = (ink.measureText(letter).width + px * .1) / (r * s.k);
        a += wide / 2;
        const x = s.x + Math.cos(a) * r * s.k, y = s.y + Math.sin(a) * r * s.k;
        if (x > -px && x < W + px && y > -px && y < H + px) { ink.save(); ink.translate(x, y); ink.rotate(a + Math.PI / 2); ink.fillText(letter, 0, 0); ink.restore(); }
        a += wide / 2;
      }
    };
    /** Everything around an opening: it hides what lies behind it. */
    const plate = (s: { x: number; y: number; k: number }, hole: number, share: number, shape?: () => void) => {
      if (hole * s.k > Math.hypot(W, H)) return;
      ink.beginPath(); ink.arc(s.x, s.y, 700 * s.k, 0, TAU);
      if (shape) shape(); else { ink.moveTo(s.x + hole * s.k, s.y); ink.arc(s.x, s.y, hole * s.k, 0, TAU); }
      const shade = ink.createRadialGradient(s.x, s.y, hole * s.k, s.x, s.y, hole * s.k * 2.1);
      shade.addColorStop(0, mix(ground, light, share + .055)); shade.addColorStop(.35, mix(ground, light, share)); shade.addColorStop(1, mix(ground, light, share * .35));
      ink.fillStyle = shade; ink.fill("evenodd");
    };

    /* The light: rays that run together in the aperture, cross, and open again. */
    const rays = (from: number, to: number) => {
      const begin = Math.max(from, eye + 170);
      if (begin >= to) return;
      for (let ray = 0; ray < 54; ray += 1) {
        const a = ray / 54 * TAU;
        ink.beginPath();
        for (let step = 0; step <= 16; step += 1) {
          const z = begin + (to - begin) * step / 16, s = seen(z), part = z / GAP;
          const r = 26 + 120 * Math.abs(Math.sin((part - 1) * Math.PI / 2.6)) + 14 * Math.sin(part * 2.3 + ray * .4), turned = a + part * .75 + turn * .6 + Math.sin(a * 2 + part) * .2;
          const x = s.x + Math.cos(turned) * r * s.k, y = s.y + Math.sin(turned) * r * s.k * .86;
          if (step) ink.lineTo(x, y); else ink.moveTo(x, y);
          if (step && step % 4 === 0) { ink.globalAlpha = Math.min(1, .16 + (z - eye - 170) / 1000) * (1 - away * (z < 0 ? .72 : 0)); line(.16 + .34 * (.5 + .5 * Math.sin(a * 2 + beat * .5 + from / GAP)), .9); ink.stroke(); ink.beginPath(); ink.moveTo(x, y); }
        }
        ink.globalAlpha = 1;
        // The message itself: short bright pieces on the rays.
        if (ray % 6 === 0 && !camera.still) {
          const z = (beat * .55 + ray * .37) % 7 * GAP;
          if (z > begin && z < to) {
            ink.beginPath();
            for (let step = 0; step <= 5; step += 1) {
              const zz = z + step * 26, s = seen(zz), part = zz / GAP, r = 26 + 120 * Math.abs(Math.sin((part - 1) * Math.PI / 2.6)) + 14 * Math.sin(part * 2.3 + ray * .4), turned = a + part * .75 + turn * .6 + Math.sin(a * 2 + part) * .2;
              const x = s.x + Math.cos(turned) * r * s.k, y = s.y + Math.sin(turned) * r * s.k * .86;
              if (step) ink.lineTo(x, y); else ink.moveTo(x, y);
            }
            line(1, 2.4); ink.lineCap = "round"; ink.stroke(); ink.lineCap = "butt";
          }
        }
      }
    };
    /** The inside of the barrel between two parts: grooves, one behind the other. */
    const barrel = (from: number, radius: number, next: number) => {
      for (let step = 9; step > 0; step -= 1) {
        const z = from + step * GAP / 10, s = seen(z);
        if (s.d < 40) continue;
        const r = radius + 30 + (next - radius) * step / 10 + 190 * smooth((step - 1) / 5);
        if (r * s.k > Math.hypot(W, H)) continue;
        ink.beginPath(); ink.arc(s.x, s.y, 700 * s.k, 0, TAU); ink.moveTo(s.x + r * s.k, s.y); ink.arc(s.x, s.y, r * s.k, 0, TAU); ink.fillStyle = mix(ground, light, .012 + .02 * (1 - step / 10)); ink.fill("evenodd");
        line(.09 + .09 * smooth(1 - s.d / 2600)); circle(s, r);
      }
    };

    const parts: ((s: ReturnType<typeof seen>) => void)[] = [
      // Front glass
      (s) => {
        plate(s, 300, .035);
        line(.75, 1.5); circle(s, 300); line(.3); [306, 312, 352, 356, 432, 437].forEach(r => circle(s, r));
        words(s, names.front, 332, 19, -Math.PI * .98 + turn * .25, .9); line(.42); ticks(s, 240, 440, 470, turn * .5, 10, 16); line(.16); ticks(s, 120, 500, 640, -turn * .3);
        line(.2); for (let index = 0; index < 7; index += 1) { ink.beginPath(); ink.arc(s.x - 40 * s.k, s.y - 30 * s.k, (250 - index * 5) * s.k, Math.PI * 1.04, Math.PI * 1.36); ink.stroke(); ink.beginPath(); ink.arc(s.x + 30 * s.k, s.y + 26 * s.k, (262 - index * 4) * s.k, Math.PI * .08, Math.PI * .26); ink.stroke(); }
      },
      // Aperture: it opens when one comes closer
      (s) => {
        const open = 62 + 205 * smooth(1.35 - s.d / 1250), blades = 9, spin = turn * .6 + (1 - open / 267) * 1.1;
        const corner = (index: number, r = open): [number, number] => { const a = index / blades * TAU + spin; return [s.x + Math.cos(a) * r * s.k, s.y + Math.sin(a) * r * s.k]; };
        plate(s, open, .05, () => { ink.moveTo(...corner(0)); for (let index = 1; index < blades; index += 1) ink.lineTo(...corner(index)); ink.closePath(); });
        for (let index = 0; index < blades; index += 1) for (let thread = 0; thread < 12; thread += 1) {
          const [x, y] = corner(index), a = (index + 1.62 + thread * .034) / blades * TAU + spin, far = 345, share = thread / 12;
          ink.beginPath(); ink.moveTo(x + (corner(index + 1)[0] - x) * share, y + (corner(index + 1)[1] - y) * share);
          ink.quadraticCurveTo(s.x + Math.cos(a - .42) * (open + far) * .56 * s.k, s.y + Math.sin(a - .42) * (open + far) * .56 * s.k, s.x + Math.cos(a) * far * s.k, s.y + Math.sin(a) * far * s.k);
          line(thread ? .13 : .72, thread ? .8 : 1.3); ink.stroke();
        }
        line(.7, 1.4); ink.beginPath(); for (let index = 0; index <= blades; index += 1) { const [x, y] = corner(index); if (index) ink.lineTo(x, y); else ink.moveTo(x, y); } ink.stroke();
        ink.beginPath(); ink.arc(s.x, s.y, 700 * s.k, 0, TAU); ink.moveTo(s.x + 345 * s.k, s.y); ink.arc(s.x, s.y, 345 * s.k, 0, TAU); ink.fillStyle = mix(ground, light, .03); ink.fill("evenodd");
        line(.6, 1.3); circle(s, 345); line(.25); circle(s, 351); circle(s, 398); words(s, names.iris, 375, 17, -Math.PI * .92 - turn * .2, .8); line(.35); ticks(s, 180, 402, 420, -turn * .4, 9, 14);
      },
      // Two groups of glass
      (s) => {
        plate(s, 246, .045); line(.7, 1.4); circle(s, 246); line(.25); [252, 304, 309].forEach(r => circle(s, r));
        words(s, names.nexus, 279, 21, Math.PI * .16 + turn * .3, .95); words(s, names.nexus, 279, 21, Math.PI * 1.16 + turn * .3, .95);
        const front = seen(2 * GAP - 190);
        if (front.d > 50) { ink.beginPath(); ink.arc(front.x, front.y, 282 * front.k, 0, TAU); ink.moveTo(front.x + 240 * front.k, front.y); ink.arc(front.x, front.y, 240 * front.k, 0, TAU, true); ink.fillStyle = mix(ground, light, .085); ink.fill(); line(.85, 1.5); circle(front, 282); circle(front, 240); words(front, names.lens, 261, 20, -Math.PI * .84 - turn * .4, 1); words(front, names.lens, 261, 20, Math.PI * .16 - turn * .4, 1);
          line(.17); for (let index = 0; index < 9; index += 1) { ink.beginPath(); ink.arc(front.x - 16 * front.k, front.y - 12 * front.k, (206 - index * 6) * front.k, Math.PI * (1.02 + index * .008), Math.PI * (1.42 - index * .012)); ink.stroke(); } }
        line(.35); ticks(s, 300, 400, 414, turn * .2, 15, 14);
      },
      // The mount: where Lens sits on Nexus, with its contacts
      (s) => {
        plate(s, 286, .06); line(.8, 1.6); circle(s, 286);
        for (let tab = 0; tab < 3; tab += 1) { const a = tab / 3 * TAU + .5 + turn * .12; ink.beginPath(); ink.arc(s.x, s.y, 288 * s.k, a, a + .92); ink.arc(s.x, s.y, 252 * s.k, a + .92, a, true); ink.closePath(); ink.fillStyle = mix(ground, light, .15); ink.fill(); line(.85, 1.3); ink.stroke(); }
        line(.3); [322, 327, 420].forEach(r => circle(s, r)); words(s, names.mount, 304, 15, -Math.PI * .93, .85);
        for (let pin = 0; pin < 11; pin += 1) {
          const a = Math.PI * (.29 + pin * .042), on = camera.still ? .8 : Math.pow(.5 + .5 * Math.sin(beat * 2.6 - pin * .62), 5), x = s.x + Math.cos(a) * 372 * s.k, y = s.y + Math.sin(a) * 372 * s.k;
          ink.save(); ink.translate(x, y); ink.rotate(a); ink.beginPath(); ink.roundRect(-26 * s.k, -10 * s.k, 52 * s.k, 20 * s.k, 10 * s.k); ink.fillStyle = mix(ground, light, .22 + .78 * on); ink.fill(); line(.7); ink.stroke(); ink.restore();
        }
        for (let screw = 0; screw < 4; screw += 1) { const a = -Math.PI * (.12 + screw * .25), c = { x: s.x + Math.cos(a) * 374 * s.k, y: s.y + Math.sin(a) * 374 * s.k, k: s.k }; line(.55); circle(c, 17); circle(c, 13); ink.beginPath(); ink.moveTo(c.x - 9 * s.k, c.y - 5 * s.k); ink.lineTo(c.x + 9 * s.k, c.y + 5 * s.k); ink.stroke(); }
      },
      // Plugins: small lenses set into a ring
      (s) => pockets(s, -1),
      // Your own: one place is free
      (s) => pockets(s, 6),
      // The sensor, where the picture arrives
      (s) => {
        ink.fillStyle = mix(ground, light, .02); ink.fillRect(-9, -9, W + 18, H + 18);
        const wide = 480, high = 320, cell = wide / 66, x0 = s.x - wide / 2 * s.k, y0 = s.y - high / 2 * s.k;
        ink.fillStyle = mix(ground, light, .05); ink.fillRect(x0, y0, wide * s.k, high * s.k);
        for (let y = 0; y < 44; y += 1) for (let x = 0; x < 66; x += 1) {
          const on = lit[(y * 66 + x) * 4 + 3] / 255, come = smooth(2.2 - s.d / 700 - ((x * 13 + y * 7) % 17) / 26), wave = camera.still ? 0 : .5 + .5 * Math.sin(x * .32 - y * .21 + beat * 1.7);
          ink.fillStyle = mix(ground, light, .09 + .07 * wave + on * come * (.72 + .12 * wave));
          ink.fillRect(x0 + (x + .16) * cell * s.k, y0 + (y + .16) * cell * s.k, cell * .7 * s.k, cell * .7 * s.k);
        }
        line(.7, 1.4); ink.strokeRect(x0 - 10 * s.k, y0 - 10 * s.k, (wide + 20) * s.k, (high + 20) * s.k); line(.25); ink.strokeRect(x0 - 26 * s.k, y0 - 26 * s.k, (wide + 52) * s.k, (high + 52) * s.k);
      },
    ];
    function pockets(s: ReturnType<typeof seen>, free: number) {
      const count = 8, spin = turn * .5 + (free < 0 ? 0 : .39);
      plate(s, 228, .045); line(.75, 1.5); circle(s, 228); line(.25); [234, 392, 398].forEach(r => circle(s, r));
      for (let index = 0; index < count; index += 1) {
        const a = index / count * TAU + spin, c = { x: s.x + Math.cos(a) * 312 * s.k, y: s.y + Math.sin(a) * 312 * s.k, k: s.k };
        if (index === free) {
          const swell = camera.still ? 0 : Math.sin(beat * 1.6) * 2; ink.beginPath(); ink.arc(c.x, c.y, 60 * s.k, 0, TAU); ink.fillStyle = mix(ground, light, 0); ink.fill(); ink.setLineDash([9 * s.k, 8 * s.k]); line(1, 1.8); circle(c, 60 + swell); ink.setLineDash([]);
          ink.beginPath(); ink.moveTo(c.x - 17 * s.k, c.y); ink.lineTo(c.x + 17 * s.k, c.y); ink.moveTo(c.x, c.y - 17 * s.k); ink.lineTo(c.x, c.y + 17 * s.k); ink.stroke();
        } else {
          const share = free < 0 ? 1 : .42;
          ink.beginPath(); ink.arc(c.x, c.y, 60 * s.k, 0, TAU); ink.fillStyle = mix(ground, light, .025); ink.fill(); line(.7 * share, 1.3); circle(c, 60); line(.3 * share); for (let ring = 1; ring < 7; ring += 1) { ink.beginPath(); ink.arc(c.x + swayX * ring * 2.4 * s.k, c.y + swayY * ring * 2.4 * s.k, (56 - ring * 6.2) * s.k, 0, TAU); ink.stroke(); }
          line(.4 * share); ticks(c, 48, 50, 57, -turn * 2);
        }
      }
      if (free < 0) names.plugins.forEach((name, index) => words(s, name, 414, 17, index / count * TAU + spin - name.length * .011, .85));
      line(.3); ticks(s, 200, 436, 450, -turn * .3, 10, 12);
    }

    /* The camera from outside: its body around the lens, and the devices that show the same picture. */
    const outside = () => {
      const s = seen(160), k = s.k, X = (x: number) => s.x + x * k, Y = (y: number) => s.y + y * k;
      const body = (inset: number) => { const l = -800 + inset, r = 800 - inset, t = -400 + inset, b = 520 - inset, c = Math.max(20, 130 - inset * .5), h = -620 + inset, w = inset * .55; ink.beginPath(); ink.moveTo(X(l + c), Y(t)); ink.lineTo(X(-400 + w), Y(t)); ink.bezierCurveTo(X(-300 + w), Y(t), X(-310 + w), Y(h), X(-190 + w), Y(h)); ink.lineTo(X(190 - w), Y(h)); ink.bezierCurveTo(X(310 - w), Y(h), X(300 - w), Y(t), X(400 - w), Y(t)); ink.lineTo(X(r - c), Y(t)); ink.quadraticCurveTo(X(r), Y(t), X(r), Y(t + c)); ink.lineTo(X(r), Y(b - c)); ink.quadraticCurveTo(X(r), Y(b), X(r - c), Y(b)); ink.lineTo(X(l + c), Y(b)); ink.quadraticCurveTo(X(l), Y(b), X(l), Y(b - c)); ink.lineTo(X(l), Y(t + c)); ink.quadraticCurveTo(X(l), Y(t), X(l + c), Y(t)); };
      const share = smooth((away - .45) / .5); ink.globalAlpha = share;
      // What stands on top: release, dial, shoe
      ink.fillStyle = mix(ground, light, .05); line(.6, 1.2);
      ink.beginPath(); ink.roundRect(X(-690), Y(-446), 130 * k, 60 * k, 10 * k); ink.fill(); ink.stroke();
      ink.beginPath(); ink.rect(X(470), Y(-470), 220 * k, 76 * k); ink.fill(); ink.stroke(); line(.3); ink.beginPath(); for (let rib = 1; rib < 22; rib += 1) { const x = X(580 - Math.cos(rib / 22 * Math.PI) * 110); ink.moveTo(x, Y(-468)); ink.lineTo(x, Y(-396)); } ink.stroke();
      line(.55, 1.1); ink.beginPath(); ink.moveTo(X(-90), Y(-620)); ink.lineTo(X(-90), Y(-648)); ink.lineTo(X(-60), Y(-648)); ink.moveTo(X(90), Y(-620)); ink.lineTo(X(90), Y(-648)); ink.lineTo(X(60), Y(-648)); ink.stroke();
      body(0); const shade = ink.createLinearGradient(0, Y(-620), 0, Y(520)); shade.addColorStop(0, mix(ground, light, .085)); shade.addColorStop(.6, mix(ground, light, .03)); shade.addColorStop(1, mix(ground, light, .015)); ink.fillStyle = shade; ink.fill();
      for (let fold = 1; fold < 26; fold += 1) { body(fold * 9); line(.22 * (1 - fold / 27)); ink.stroke(); }
      line(.85, 1.6); body(0); ink.stroke();
      // The grip, ruled like the cloth
      for (let rib = 0; rib < 17; rib += 1) { const x = -770 + rib * 13; ink.beginPath(); ink.moveTo(X(x), Y(-250)); ink.bezierCurveTo(X(x + 34 + rib * 3), Y(-60), X(x + 34 + rib * 3), Y(230), X(x), Y(410)); line(.14 + .2 * Math.sin(rib / 16 * Math.PI)); ink.stroke(); }
      ink.fillStyle = mix(ground, light, .95); ink.textAlign = "center"; ink.textBaseline = "middle"; ink.font = `600 ${62 * k}px ${font}`; ink.fillText("NEXUS", X(0), Y(-548));
      line(.4); for (const [x, y, r] of [[610, -270, 26], [610, 330, 40]]) { ink.beginPath(); ink.arc(X(x), Y(y), r * k, 0, TAU); ink.stroke(); ink.beginPath(); ink.arc(X(x), Y(y), r * .7 * k, 0, TAU); ink.stroke(); }
      // The devices, and the picture in points of light
      const show = (x: number, y: number, wide: number, high: number, round: number, columns: number, rows: number, on: (x: number, y: number) => number) => {
        ink.beginPath(); ink.roundRect(X(x), Y(y), wide * k, high * k, round * k); ink.fillStyle = mix(ground, light, .03); ink.fill(); line(.85, 1.5); ink.stroke(); line(.25); ink.beginPath(); ink.roundRect(X(x + 12), Y(y + 12), (wide - 24) * k, (high - 24) * k, round * .6 * k); ink.stroke();
        const cw = (wide - 52) / columns, ch = (high - 52) / rows;
        for (let row = 0; row < rows; row += 1) for (let column = 0; column < columns; column += 1) { const wave = camera.still ? 0 : .5 + .5 * Math.sin(column * .35 - row * .24 + beat * 1.7); ink.fillStyle = mix(ground, light, .08 + .06 * wave + on(column, row) * (.68 + .18 * wave)); ink.fillRect(X(x + 26 + (column + .14) * cw), Y(y + 26 + (row + .14) * ch), cw * .72 * k, ch * .72 * k); }
      };
      const bars = (list: readonly (readonly [number, number, number])[]) => (x: number, y: number) => (list.some(([row, from, to]) => y === row && x >= from && x < to) ? 1 : 0);
      const phoneX = 960, laptopX = 1190;
      show(laptopX, -210, 640, 430, 26, 44, 28, bars([[2, 1, 7], [6, 1, 8], [8, 1, 6], [10, 1, 9], [12, 1, 7], [5, 26, 33], [8, 12, 31], [10, 12, 28], [12, 12, 20], [16, 24, 33], [19, 12, 30], [21, 12, 32], [23, 12, 24], [4, 36, 42], [6, 36, 40], [11, 36, 42], [13, 36, 39], [18, 36, 42], [20, 36, 41]]));
      ink.beginPath(); ink.moveTo(X(laptopX - 50), Y(262)); ink.lineTo(X(laptopX + 690), Y(262)); ink.lineTo(X(laptopX + 656), Y(222)); ink.lineTo(X(laptopX - 16), Y(222)); ink.closePath(); ink.fillStyle = mix(ground, light, .07); ink.fill(); line(.8, 1.4); ink.stroke();
      show(phoneX, -110, 200, 420, 34, 12, 27, bars([[2, 1, 6], [5, 5, 11], [8, 1, 10], [10, 1, 8], [12, 1, 5], [15, 6, 11], [18, 1, 9], [20, 1, 11], [22, 1, 6]]));
      // The picture on its way to them
      for (const [toX, toY, high] of [[phoneX + 100, -110, -560], [laptopX + 330, -210, -760]]) for (let thread = 0; thread < 7; thread += 1) { ink.beginPath(); ink.moveTo(X(580), Y(-470)); ink.bezierCurveTo(X(660 + thread * 7), Y(high - thread * 15), X(toX - 40 + thread * 7), Y(high - thread * 15), X(toX), Y(toY)); line(thread ? .12 : .4); ink.stroke(); if (!thread && !camera.still) { ink.setLineDash([26 * k, 210 * k]); ink.lineDashOffset = -beat * 190 * k; line(1, 2.4); ink.stroke(); ink.setLineDash([]); } }
      ink.globalAlpha = 1;
    };

    /* The whole camera from a higher point. At `high` 0 this is exactly the view straight into the lens. */
    const fromAbove = () => {
      const rise = smooth(high) + Math.max(0, high - 1) * .4, pitch = rise * (.66 - swayY * .07), yaw = rise * (-.5 + swayX * .12 + Math.sin(beat * .17) * .05), far = STAND + GAP * high + (1920 * (narrow ? 1.7 : 1) - GAP) * high * high, aim = 430 * rise;
      const cp = Math.cos(pitch), sp = Math.sin(pitch), cy = Math.cos(yaw), sy = Math.sin(yaw);
      const ex = -sy * cp * far, ey = -sp * far, ez = aim - cy * cp * far;
      const on = (x: number, y: number, z: number): [number, number] => { const vx = x - ex, vy = y - ey, vz = z - ez, k = focal / Math.max(30, vx * sy * cp + vy * sp + vz * cy * cp); return [midX + (vx * cy - vz * sy) * k, midY + (-vx * sy * sp + vy * cp - vz * cy * sp) * k]; };
      const trace = (points: readonly (readonly [number, number])[], z: number, close = true) => { points.forEach(([x, y], index) => { const [px, py] = on(x, y, z); if (index) ink.lineTo(px, py); else ink.moveTo(px, py); }); if (close) ink.closePath(); };
      const round = (r: number, count = 84) => Array.from({ length: count }, (_, index) => [Math.cos(index / count * TAU) * r, Math.sin(index / count * TAU) * r] as const);
      const ring = (r: number, z: number) => { ink.beginPath(); trace(round(r), z); };
      const strokes = (count: number, from: number, to: number, z: number, z2 = z, spin = 0) => { ink.beginPath(); for (let index = 0; index < count; index += 1) { const a = index / count * TAU + spin, c = Math.cos(a), n = Math.sin(a), [x, y] = on(c * from, n * from, z), [x2, y2] = on(c * to, n * to, z2); ink.moveTo(x, y); ink.lineTo(x2, y2); } ink.stroke(); };
      /** Letters on a face that looks forward. */
      const letter = (text: string, x: number, y: number, z: number, size: number, angle = 0) => { const [px, py] = on(x, y, z), c = Math.cos(angle), n = Math.sin(angle), [ax, ay] = on(x + c, y + n, z), [bx, by] = on(x - n, y + c, z); ink.save(); ink.transform(ax - px, ay - py, bx - px, by - py, px, py); ink.font = `500 ${size}px ${font}`; ink.fillText(text, 0, 0); ink.restore(); };
      ink.fillStyle = mix(ground, light, 0); ink.fillRect(0, 0, W, H);
      const shape: [number, number][] = [];
      { const l = -800, r = 800, t = -400, b = 520, h = -620, c = 130, curve = (from: [number, number], one: [number, number], two: [number, number], to: [number, number]) => { for (let index = 1; index <= 9; index += 1) { const u = index / 9, v = 1 - u; shape.push([0, 1].map(axis => v * v * v * from[axis] + 3 * v * v * u * one[axis] + 3 * v * u * u * two[axis] + u * u * u * to[axis]) as [number, number]); } }, bend = (from: [number, number], over: [number, number], to: [number, number]) => curve(from, [from[0] + (over[0] - from[0]) * .67, from[1] + (over[1] - from[1]) * .67], [to[0] + (over[0] - to[0]) * .67, to[1] + (over[1] - to[1]) * .67], to);
        shape.push([l + c, t], [-400, t]); curve([-400, t], [-300, t], [-310, h], [-190, h]); shape.push([190, h]); curve([190, h], [310, h], [300, t], [400, t]); shape.push([r - c, t]); bend([r - c, t], [r, t], [r, t + c]); shape.push([r, b - c]); bend([r, b - c], [r, b], [r - c, b]); shape.push([l + c, b]); bend([l + c, b], [l, b], [l, b - c]); shape.push([l, t + c]); bend([l, t + c], [l, t], [l + c, t]); }
      const FRONT = 780, BACK = 1290, scaled = (share: number) => shape.map(([x, y]) => [x * share, (y + 30) * share - 30] as const);
      // The body, slice by slice from the back to the front
      for (let slice = 0; slice <= 34; slice += 1) { const z = BACK - (BACK - FRONT) * slice / 34, edge = Math.min(slice, 34 - slice), share = 1 - .022 * Math.pow(Math.max(0, 1 - edge / 4), 2); ink.beginPath(); trace(scaled(share), z); ink.fillStyle = mix(ground, light, .03 + .035 * slice / 34); ink.fill(); line(slice === 34 ? .9 : slice % 11 === 0 ? .42 : .2, slice === 34 ? 1.5 : .8); ink.stroke(); }
      for (let fold = 1; fold < 15; fold += 1) { ink.beginPath(); trace(scaled(1 - fold * .022), FRONT); line(.2 * (1 - fold / 16), .8); ink.stroke(); }
      line(.2, .8); for (let rib = 0; rib < 13; rib += 1) { ink.beginPath(); trace(Array.from({ length: 13 }, (_, index) => { const u = index / 12; return [-770 + rib * 15 + Math.sin(u * Math.PI) * (26 + rib * 3), -250 + u * 660] as const; }), FRONT - 1, false); ink.stroke(); }
      // On top: release, dial, shoe
      const drum = (x: number, z: number, r: number, from: number, to: number, count: number) => { const cap = (y: number) => { ink.beginPath(); for (let index = 0; index <= 40; index += 1) { const a = index / 40 * TAU, [px, py] = on(x + Math.cos(a) * r, y, z + Math.sin(a) * r); if (index) ink.lineTo(px, py); else ink.moveTo(px, py); } }; for (let step = 0; step <= 7; step += 1) { cap(from + (to - from) * step / 7); ink.fillStyle = mix(ground, light, .06); ink.fill(); line(step === 7 ? .9 : .3, step === 7 ? 1.4 : .8); ink.stroke(); } line(.4, .8); ink.beginPath(); for (let index = 0; index < count; index += 1) { const a = index / count * TAU, [px, py] = on(x + Math.cos(a) * r * .72, to, z + Math.sin(a) * r * .72), [qx, qy] = on(x + Math.cos(a) * r * .94, to, z + Math.sin(a) * r * .94); ink.moveTo(px, py); ink.lineTo(qx, qy); } ink.stroke(); };
      drum(580, 1040, 108, -400, -470, 48); drum(-620, 960, 62, -400, -440, 0);
      for (const side of [-1, 1]) for (let step = 0; step < 4; step += 1) { ink.beginPath(); const x = side * (88 - step * 9), [ax, ay] = on(x, -624 - step * 7, 930), [bx, by] = on(x, -624 - step * 7, 1170); ink.moveTo(ax, ay); ink.lineTo(bx, by); line(step === 3 ? .8 : .35, 1); ink.stroke(); }
      ink.fillStyle = mix(ground, light, .95); ink.textAlign = "center"; ink.textBaseline = "middle"; letter("NEXUS", 0, -545, FRONT - 1, 66);
      // The barrel: rings from the mount to the front, with two ribbed grips
      const width = (z: number) => z > 690 ? 400 : z > 660 ? 400 + (690 - z) * 1.3 : z > 90 ? 439 : 439 + (90 - z) * .42;
      for (let slice = 0; slice <= 62; slice += 1) { const z = FRONT - FRONT * slice / 62, r = width(z), strong = slice === 0 || slice === 62 || [9, 13, 22, 26, 47, 52].includes(slice); ring(r, z); ink.fillStyle = mix(ground, light, .035 + .03 * slice / 62); ink.fill(); line(strong ? .72 : .17, strong ? 1.3 : .8); ink.stroke(); if (slice === 22) { line(.5, 1); strokes(120, width(z) + 1, width(z) + 1, z, FRONT - FRONT * 13 / 62, turn); } if (slice === 47) { line(.55, 1.1); strokes(150, width(z) + 1, width(z) + 1, z, FRONT - FRONT * 26 / 62, -turn); } }
      // The front with its engraving, and what one sees through the glass
      line(.42, .9); strokes(240, 440, 470, 0, 0, turn * .5); line(.3); [437, 356, 352, 312, 306].forEach(r => { ring(r, 0); ink.stroke(); });
      ink.fillStyle = mix(ground, light, .95); ink.font = `500 19px ${font}`; { let a = -Math.PI * .98 + turn * .25; for (const sign of names.front) { ink.font = `450 19px ${font}`; const wide = (ink.measureText(sign).width + 1.9) / 332; a += wide / 2; letter(sign, Math.cos(a) * 332, Math.sin(a) * 332, 0, 19, a + Math.PI / 2); a += wide / 2; } }
      ink.save(); ring(300, 0); ink.clip(); ink.fillStyle = mix(ground, light, .012); ink.fill();
      for (let step = 9; step > 0; step -= 1) { ring(300 + 8 * step, step * 100); line(.1 + .02 * (9 - step), .8); ink.stroke(); }
      { const spin = turn * .6 + (1 - 62 / 267) * 1.1, corner = (index: number) => { const a = index / 9 * TAU + spin; return [Math.cos(a) * 62, Math.sin(a) * 62] as const; }; for (let index = 0; index < 9; index += 1) for (let thread = 0; thread < 7; thread += 1) { const [x, y] = corner(index), [nx, ny] = corner(index + 1), share = thread / 7, a = (index + 1.62 + thread * .058) / 9 * TAU + spin, [sx, sy2] = [x + (nx - x) * share, y + (ny - y) * share], [mx, my] = [Math.cos(a - .42) * 228, Math.sin(a - .42) * 228], [tx, ty] = [Math.cos(a) * 345, Math.sin(a) * 345]; ink.beginPath(); trace(Array.from({ length: 9 }, (_, part) => { const u = part / 8, v = 1 - u; return [v * v * sx + 2 * v * u * mx + u * u * tx, v * v * sy2 + 2 * v * u * my + u * u * ty] as const; }), GAP, false); line(thread ? .14 : .72, thread ? .8 : 1.2); ink.stroke(); } ink.beginPath(); trace(Array.from({ length: 9 }, (_, index) => corner(index)), GAP); ink.fillStyle = mix(ground, light, .3); ink.fill(); line(.8, 1.3); ink.stroke(); }
      ink.restore(); line(.9, 1.7); ring(300, 0); ink.stroke();
      // The light falls into the lens.
      for (let ray = 0; ray < 46; ray += 1) { const a = ray / 46 * TAU, reach = (z: number) => 210 + -z * (.2 + .05 * Math.sin(ray * 2.4)); const point = (z: number) => on(Math.cos(a - z * .00016) * reach(z), Math.sin(a - z * .00016) * reach(z), z); for (let part = 0; part < 4; part += 1) { ink.beginPath(); ink.moveTo(...point(-part * 420)); ink.lineTo(...point(-(part + 1) * 420)); line(.3 * (1 - part / 4), .9); ink.stroke(); } if (ray % 4 === 0 && !camera.still) { const z = -1680 + (beat * 620 + ray * 233) % 1680; ink.beginPath(); ink.moveTo(...point(z)); ink.lineTo(...point(Math.min(0, z + 74))); line(1, 2.4); ink.lineCap = "round"; ink.stroke(); ink.lineCap = "butt"; } }
      };

    const HOLES = [300, 330, 246, 286, 228, 228, 300], end = 6 * GAP;
    // For the moment in which one view turns into the other both are drawn whole and then laid over each other.
    const turns = high > .02 && high < .2;
    if (turns) { fromAbove(); before.width = view.width; before.height = view.height; before.getContext("2d")!.drawImage(view, 0, 0); ink.fillStyle = mix(ground, light, 0); ink.fillRect(0, 0, W, H); }
    if (high < .2) {
    if (away > .4) outside();
    ink.save();
    if (away > .001) { const front = seen(0); ink.beginPath(); ink.arc(front.x, front.y, 476 * front.k + (1 - away) * (1 - away) * W * 1.6, 0, TAU); ink.clip(); }
    for (let index = 6; index >= 0; index -= 1) {
      const s = seen(index * GAP);
      if (index < 6) { barrel(index * GAP, HOLES[index], HOLES[index + 1]); rays(index * GAP, Math.min(end, (index + 1) * GAP)); }
      // A part one goes through dissolves just before the eye.
      if (s.d > 90) { const there = smooth((s.d - 90) / 260); ink.globalAlpha = there; parts[index](s); ink.globalAlpha = 1; }
    }
    if (away > .5) { const front = seen(0); ink.globalAlpha = smooth((away - .5) / .4); line(.9, 1.8); circle(front, 474); ink.globalAlpha = 1; }
    ink.restore();
    if (eye < 0) rays(eye + 60, 0);
    }
    if (turns) { ink.globalAlpha = smooth((high - .02) / .17); ink.drawImage(before, 0, 0, W, H); ink.globalAlpha = 1; } else if (high >= .2) fromAbove();
    frame = requestAnimationFrame(draw);
  };
  frame = requestAnimationFrame(draw);
  return () => cancelAnimationFrame(frame);
}
