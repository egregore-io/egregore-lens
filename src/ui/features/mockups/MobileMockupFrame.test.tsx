// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import marks from "../../../../electron/mockupMarks.cjs?raw";
import choiceKeys from "../../../../electron/mockupChoiceKeys.cjs?raw";
import mobilePicker from "./mobilePicker.js?raw";
import { afterEach, expect, it, vi } from "vitest";
import { MobileMockupFrame } from "./MobileMockupFrame";

// The frame puts the measure of the marks before the picker.
const picker = [marks, choiceKeys].map((part) => part.replace(/\bif \(typeof module[^\n]*/, "")).join("\n") + mobilePicker;

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it("loads scoped HTML, relative CSS, nested font and JS without granting same origin", async () => {
  const key = "a".repeat(32);
  const path = "/lens/mockup-data/" + key;
  const files = new Map([
    [path + "/index.html", '<link rel="stylesheet" href="styles/app.css"><body class="dark"><img src="../outside.png"><script src="app.js"></script></body>'],
    [path + "/styles/app.css", "@font-face{src:url('../font.woff')}"],
    [path + "/font.woff", "font"],
    [path + "/app.js", "void 0"],
  ]);
  const read = vi.fn(async (url: string) => new Response(files.get(url)));
  vi.stubGlobal("fetch", read);
  render(<MobileMockupFrame name="Demo" url={"https://lens-mockups.invalid/" + key + "/index.html"} />);
  const frame = await screen.findByTitle("Demo");
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  const html = frame.getAttribute("srcdoc")!;
  expect(html).toContain("default-src 'none'");
  expect(html).toContain('class="dark"');
  expect(html).toContain("data:text/css");
  expect(html).toContain("data:text/javascript");
  expect(html).not.toContain(key);
  expect(read.mock.calls.map(call => call[0])).toEqual([...files.keys()]);
});

it("puts nothing of its own script within reach of the page", async () => {
  vi.stubGlobal("fetch", async () => new Response("<p>Example</p>"));
  render(<MobileMockupFrame name="Closed" url={"https://lens-mockups.invalid/" + "f".repeat(32) + "/index.html"} />);
  const html = (await screen.findByTitle("Closed")).getAttribute("srcdoc")!;
  const [own] = new DOMParser().parseFromString(html, "text/html").scripts;
  for (const name of ["mockupMarks", "mockupEditEngine"]) expect(own!.text).toContain(`function ${name}(`);
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  try {
    const guest = iframe.contentWindow as Window & typeof globalThis;
    const post = vi.spyOn(guest.parent, "postMessage").mockImplementation(() => {});
    Object.assign(guest, { MessageChannel: class { port1 = { postMessage: vi.fn() }; port2 = {}; } });
    const before = Object.getOwnPropertyNames(guest);
    guest.eval(own!.text);
    expect(post).toHaveBeenCalled(); // the picker ran and asked Lens for its line
    expect(Object.getOwnPropertyNames(guest).filter(name => !before.includes(name))).toEqual([]);
  } finally {
    vi.restoreAllMocks();
    iframe.remove();
  }
});

it("uses only element paths in the opaque frame and focuses only a verified matching target", async () => {
  vi.stubGlobal("fetch", async () => new Response("<p>Example</p>"));
  const props = {
    name: "Example", url: "https://lens-mockups.invalid/" + "b".repeat(32) + "/index.html",
    targets: [{ key: "element:0", quote: "Example" }], focusKey: "element:0", onAnchors: vi.fn(),
  };
  const { rerender } = render(<MobileMockupFrame {...props} />);
  const source = (await screen.findByTitle("Example") as HTMLIFrameElement).contentWindow;
  const { port1, port2 } = new MessageChannel();
  const receive = vi.fn();
  port2.onmessage = e => receive(e.data);
  window.dispatchEvent(new MessageEvent("message", {
    data: "lens-mockup-picker", origin: "null", source, ports: [port1],
  }));
  await waitFor(() => expect(receive).toHaveBeenCalledWith({ type: "targets", revision: 1, keys: ["element:0"] }));
  const rect = [.05, .1, .5, .03];
  const report = (revision: number, quote: string, bounds = rect) =>
    port2.postMessage({ type: "anchors", revision, anchors: [{ quote, rect: bounds }] });
  report(0, "Example");
  report(1, "Example", [1, NaN, 0, 0]);
  report(1, "Changed");
  await waitFor(() => expect(props.onAnchors).toHaveBeenCalledExactlyOnceWith([{ key: "element:0", rect: null }]));
  expect(receive).toHaveBeenCalledTimes(1);
  report(1, "Example");
  const focus = { type: "focus", revision: 1, index: 0 };
  await waitFor(() => expect(receive).toHaveBeenLastCalledWith(focus));
  expect(props.onAnchors).toHaveBeenLastCalledWith([{ key: "element:0", rect }]);
  rerender(<MobileMockupFrame {...props} focusSerial={2} />);
  await waitFor(() => expect(receive).toHaveBeenCalledTimes(3));
  expect(receive).toHaveBeenLastCalledWith(focus);
  // In the page but out of sight: no rect, and not called missing. Only for the element it was written on.
  const out = (hidden: unknown, quote = "Example") => port2.postMessage({ type: "anchors", revision: 1, anchors: [{ quote, hidden }] });
  out(true);
  await waitFor(() => expect(props.onAnchors).toHaveBeenLastCalledWith([{ key: "element:0", rect: null, hidden: true }]));
  const heard = props.onAnchors.mock.calls.length;
  out("yes");
  out(true, "Changed");
  await waitFor(() => expect(props.onAnchors).toHaveBeenLastCalledWith([{ key: "element:0", rect: null }]));
  expect(props.onAnchors).toHaveBeenCalledTimes(heard + 1);
  port2.close();
});

it("remeasures on resize, scrolls the target above the phone sheet and detects removal", async () => {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  try {
    const guest = iframe.contentWindow as Window & typeof globalThis;
    const { port1, port2 } = new MessageChannel();
    const reports = vi.fn();
    port2.onmessage = e => { if (e.data.type === "anchors") reports(e.data.anchors); };
    const el = guest.document.createElement("p");
    el.textContent = "Target";
    guest.document.body.append(el);
    let top = 600;
    Object.defineProperty(guest.document.documentElement, "scrollHeight", { value: 1000 });
    Object.defineProperty(guest.document.documentElement, "clientWidth", { value: 320 });
    Object.assign(guest, {
      innerHeight: 500, scrollBy: vi.fn(), ResizeObserver: class { observe() {} },
      MessageChannel: class { port1 = port1; port2 = {}; },
      requestAnimationFrame: (fn: () => void) => guest.setTimeout(fn, 0),
    });
    Object.assign(el, {
      scrollIntoView: vi.fn(), getClientRects: () => [{}],
      getBoundingClientRect: () => ({ left: 32, top, width: 160, height: 20 }),
    });
    guest.Function("parent", picker)({ postMessage: vi.fn() });
    port2.postMessage({ type: "targets", revision: 1, keys: ["element:0"] });
    await waitFor(() => expect(reports).toHaveBeenCalledWith([{ quote: "Target", rect: [.1, .6, .5, .02] }]));
    top = 400;
    guest.dispatchEvent(new guest.Event("resize"));
    await waitFor(() => expect(reports).toHaveBeenCalledWith([{ quote: "Target", rect: [.1, .4, .5, .02] }]));
    port2.postMessage({ type: "focus", revision: 1, index: 0 });
    await waitFor(() => expect(guest.scrollBy).toHaveBeenCalledWith(expect.objectContaining({ top: 260 })));
    expect(el.scrollIntoView).toHaveBeenCalled();
    el.remove();
    guest.dispatchEvent(new guest.Event("resize"));
    await waitFor(() => expect(reports).toHaveBeenLastCalledWith([null]));
    port1.close();
    port2.close();
  } finally {
    iframe.remove();
  }
});

it("shows a run board's saved text edits on leaf elements only, by the desktop picker's element paths", async () => {
  // body: <h1>Title</h1>, text, <p>Line one</p>, <div><b>Bold</b></div>
  vi.stubGlobal("fetch", async () => new Response("<body><h1>Title</h1>\n<p>Line one of content.</p><div><b>Bold</b></div></body>"));
  render(<MobileMockupFrame name="Edited" url={"https://lens-mockups.invalid/" + "c".repeat(32) + "/index.html"}
    texts={[
      { key: "element:2", text: "Line one, tightened." },
      { key: "element:3", text: "replaces markup?" },
      { key: "element:9", text: "missing" },
      { key: "bad", text: "ignored" },
    ]} />);
  const html = (await screen.findByTitle("Edited")).getAttribute("srcdoc")!;
  expect(html).toContain("<p>Line one, tightened.</p>");
  expect(html).not.toContain("Line one of content.");
  expect(html).toContain("<div><b>Bold</b></div>");
  expect(html).toContain("<h1>Title</h1>");
});

it("asks the phone picker to pick at a point once connected, once per request", async () => {
  vi.stubGlobal("fetch", async () => new Response("<p>Example</p>"));
  const onPickAtDone = vi.fn();
  render(<MobileMockupFrame name="Pick" url={"https://lens-mockups.invalid/" + "d".repeat(32) + "/index.html"}
    pickAt={{ x: 0.3, y: 0.4, serial: 1 }} onPickAtDone={onPickAtDone} />);
  const source = (await screen.findByTitle("Pick") as HTMLIFrameElement).contentWindow;
  const { port1, port2 } = new MessageChannel();
  const receive = vi.fn();
  port2.onmessage = e => receive(e.data);
  window.dispatchEvent(new MessageEvent("message", { data: "lens-mockup-picker", origin: "null", source, ports: [port1] }));
  await waitFor(() => expect(receive).toHaveBeenCalledWith({ type: "pick-at", x: 0.3, y: 0.4 }));
  expect(onPickAtDone).toHaveBeenCalledOnce();
});

// run the real picker in a same-realm frame and drive its capture listeners directly,
// since synthetic DOM events are never trusted.
function pickerGuest() {
  const iframe = document.createElement("iframe");
  document.body.append(iframe);
  const guest = iframe.contentWindow as Window & typeof globalThis;
  const { port1, port2 } = new MessageChannel();
  const picks = vi.fn();
  port2.onmessage = e => { if (e.data.type === "pick") picks(e.data.key); };
  const handlers: Record<string, ((e: unknown) => void)[]> = {};
  Object.assign(guest, {
    addEventListener: (type: string, fn: (e: unknown) => void) => (handlers[type] ??= []).push(fn),
    requestAnimationFrame: (fn: () => void) => guest.setTimeout(fn, 0),
    MessageChannel: class { port1 = port1; port2 = {}; },
  });
  const button = guest.document.createElement("button");
  button.textContent = "Buy";
  guest.document.body.append(guest.document.createElement("p"), button);
  guest.Function("parent", picker)({ postMessage: vi.fn() });
  const fire = (type: string, x: number, y: number) => {
    const event = { type, isTrusted: true, isPrimary: true, button: 0, pointerId: 1, target: button,
      clientX: x, clientY: y, preventDefault: vi.fn(), stopImmediatePropagation: vi.fn() };
    for (const fn of handlers[type] ?? []) fn(event);
    return event;
  };
  const mode = async (picking: boolean) => {
    port2.postMessage({ type: "mode", picking });
    await new Promise(r => setTimeout(r, 10));
  };
  const done = () => { port1.close(); port2.close(); iframe.remove(); };
  return { fire, mode, picks, done };
}
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));

it("in Note mode a tap picks and its click is suppressed; a scroll or drag never picks", async () => {
  const g = pickerGuest();
  try {
    await g.mode(true);
    g.fire("pointerdown", 50, 50);
    await wait(80);
    g.fire("pointermove", 53, 54);
    g.fire("pointerup", 53, 54);
    await waitFor(() => expect(g.picks).toHaveBeenCalledExactlyOnceWith("element:1"));
    const click = g.fire("click", 53, 54);
    expect(click.preventDefault).toHaveBeenCalled();
    expect(click.stopImmediatePropagation).toHaveBeenCalled();

    g.fire("pointerdown", 50, 200);
    g.fire("pointermove", 50, 150);
    g.fire("scroll", 0, 0);
    g.fire("pointerup", 50, 150);
    g.fire("pointerdown", 50, 50);
    g.fire("pointerup", 70, 50);
    await wait(500);
    expect(g.picks).toHaveBeenCalledTimes(1);
  } finally {
    g.done();
  }
});

it("in Look mode a tap does nothing and lets the click through; a hold still picks", async () => {
  const g = pickerGuest();
  try {
    await g.mode(false);
    g.fire("pointerdown", 50, 50);
    await wait(80);
    g.fire("pointerup", 50, 50);
    const click = g.fire("click", 50, 50);
    expect(click.preventDefault).not.toHaveBeenCalled();
    await wait(500);
    expect(g.picks).not.toHaveBeenCalled();
    g.fire("pointerdown", 50, 50);
    await wait(520);
    await waitFor(() => expect(g.picks).toHaveBeenCalledExactlyOnceWith("element:1"));
    g.fire("pointerup", 50, 50);
    await wait(20);
    expect(g.picks).toHaveBeenCalledTimes(1);
  } finally {
    g.done();
  }
});

it("posts the picking mode to the phone page on connect and on every change", async () => {
  vi.stubGlobal("fetch", async () => new Response("<p>Example</p>"));
  const url = "https://lens-mockups.invalid/" + "e".repeat(32) + "/index.html";
  const { rerender } = render(<MobileMockupFrame name="Mode" url={url} picking />);
  const source = (await screen.findByTitle("Mode") as HTMLIFrameElement).contentWindow;
  const { port1, port2 } = new MessageChannel();
  const receive = vi.fn();
  port2.onmessage = e => { if (e.data.type === "mode") receive(e.data.picking); };
  window.dispatchEvent(new MessageEvent("message", { data: "lens-mockup-picker", origin: "null", source, ports: [port1] }));
  await waitFor(() => expect(receive).toHaveBeenCalledWith(true));
  rerender(<MobileMockupFrame name="Mode" url={url} picking={false} />);
  await waitFor(() => expect(receive).toHaveBeenLastCalledWith(false));
  rerender(<MobileMockupFrame name="Mode" url={url} picking={false} />);
  rerender(<MobileMockupFrame name="Mode" url={url} picking />);
  await waitFor(() => expect(receive).toHaveBeenLastCalledWith(true));
  expect(receive.mock.calls.map(c => c[0])).toEqual([true, false, true]);
  port2.close();
});
