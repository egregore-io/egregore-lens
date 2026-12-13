// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import picker from "./mobilePicker.js?raw";
import { afterEach, expect, it, vi } from "vitest";
import { MobileMockupFrame } from "./MobileMockupFrame";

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
