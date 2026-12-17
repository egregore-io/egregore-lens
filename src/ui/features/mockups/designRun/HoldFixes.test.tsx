// @vitest-environment jsdom
// T-1561 HOLD (Tester, 4872b1821): focused tests for the fixes his probes (TimberGate.test.tsx) don't cover.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { DesignRunView, type DesignRunHeader, type DesignRunViewProps } from "./DesignRunView";
import { revisionCoverage, type DesignRunManifest } from "./designRunModel";
import { sampleRun } from "./designRunTestRun";

const seen = vi.hoisted(() => ({
  hosts: [] as Record<string, unknown>[],
  requests: [] as Record<string, unknown>[],
  saved: null as null | Record<string, unknown>,
  html: null as null | string,
  heights: [] as [string, number][],
}));
vi.mock("../MockupReviewHost", async () => {
  const { useEffect } = await import("react");
  return {
    MockupReviewHost: (props: Record<string, unknown> & { path: string; onFileChange?: (p: string, f: never) => void }) => {
      seen.hosts.push(props);
      const { onFileChange, path } = props;
      useEffect(() => {
        if (seen.saved) onFileChange?.(path, seen.saved as never);
      }, [onFileChange, path]);
      return <div data-testid="live-board" data-path={path} />;
    },
  };
});
const runtimeFixture = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/runtime")>(),
  useLensRuntimeOptional: () => runtimeFixture.runtime,
}));
vi.mock("../MobileMockupFrame", () => ({
  MobileMockupFrame: (props: { url: string; name: string }) => <div data-testid="mobile-frame" data-url={props.url}>{props.name}</div>,
}));
vi.mock("./boardPreviews", () => ({
  BoardPreviewRenderer: () => null,
  previewKey: (path: string, review?: { version: number }) => `${path}|${review?.version ?? "file"}`,
  rememberPageHeight: (key: string, h: number) => seen.heights.push([key, h]),
  useBoardPreview: (request: Record<string, unknown> | null) => {
    if (request) seen.requests.push(request);
    return { src: null, failed: false, pageHeight: null, html: seen.html };
  },
}));

// One file per board, as a published run has.
const distinct: DesignRunManifest = {
  ...sampleRun,
  revisions: sampleRun.revisions.map((r) => ({ ...r, boards: r.boards.map((b) => ({ ...b, entry: `revisions/${r.id}/${b.screen}-${b.state}.html` })) })),
};

function setup(overrides: Partial<DesignRunViewProps> = {}) {
  const props: DesignRunViewProps = {
    run: distinct, root: "/w/run", manifestPath: "/w/run/design-run.json", target: null, lastSelection: null,
    onSelectionChange: () => undefined, mode: "canvas", onModeChange: () => undefined, ...overrides,
  };
  function Pane(extra: Partial<DesignRunViewProps>) {
    const [h, setH] = useState<DesignRunHeader | null>(null);
    const [mode, setMode] = useState(props.mode);
    return (
      <>
        {h ? (
          <div data-testid="pane-header">
            <button type="button" aria-label="Canvas" onClick={() => setMode("canvas")} />
            <button type="button" aria-label="Approve" onClick={h.onApprove} />
          </div>
        ) : null}
        <DesignRunView {...props} {...extra} mode={mode} onModeChange={setMode} onHeaderChange={setH} />
      </>
    );
  }
  return render(<Pane />);
}

afterEach(() => {
  cleanup();
  seen.hosts = [];
  seen.requests = [];
  seen.saved = null;
  seen.html = null;
  seen.heights = [];
  runtimeFixture.runtime = null;
  vi.restoreAllMocks();
});

it("6.1 names exactly what a revision covers, down to a missing state or viewport", () => {
  const partial = { ...distinct.revisions[1]!, boards: distinct.revisions[1]!.boards.filter((b) =>
    b.screen !== "home" && !(b.screen === "manager" && b.state === "empty" && b.viewport === "phone")) };
  const c = revisionCoverage(distinct, partial);
  expect(c.sheetText).toBe("all two screens in B1 (Agents, Accounts)");
  expect(c.screensText).toBe("Two of three screens");
  expect(c.gaps).toEqual(["Home", "Accounts · Empty on phone"]);
  expect(revisionCoverage(distinct, distinct.revisions[0]!).sheetText).toBe("all three screens of this revision");
});

it("6.1 the sheet lists what C3 lacks, and G5 a chosen ticket comes back through onChoose", () => {
  const onChoose = vi.fn();
  setup({ onApprove: async () => undefined, ticketPicker: { options: [{ id: "T-9", label: "T-9 · Nexus" }], value: null, onChoose } });
  fireEvent.click(within(screen.getByTestId("pane-header")).getByRole("button", { name: "Approve" }));
  const sheet = screen.getByRole("dialog");
  expect(sheet.textContent).toContain("Approve all two screens in C3 (Agents, Accounts) at both sizes?");
  expect(sheet.textContent).toContain("Not in C3: Home.");
  const input = within(sheet).getByRole("combobox", { name: "Ticket" });
  fireEvent.change(input, { target: { value: "9" } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onChoose).toHaveBeenCalledWith("T-9");
});

it("the sheet shows the preselected ticket as a chip and approves on exactly that ticket", async () => {
  const onApprove = vi.fn(async () => undefined);
  setup({ onApprove, ticketPicker: { options: [{ id: "T-9", label: "T-9 · Nexus" }, { id: "T-8", label: "T-8 · Other" }], value: "T-9", reason: "Named in the folder", onChoose: vi.fn() } });
  fireEvent.click(within(screen.getByTestId("pane-header")).getByRole("button", { name: "Approve" }));
  const sheet = screen.getByRole("dialog");
  expect(within(sheet).getByTestId("approve-ticket-chip").textContent).toContain("T-9");
  expect(within(sheet).getByRole("button", { name: "Change ticket (T-9)" })).toBeTruthy();
  await act(async () => { fireEvent.click(within(sheet).getByRole("button", { name: "Approve" })); });
  expect(onApprove).toHaveBeenCalledWith(expect.any(String), undefined, "T-9");
});

const versions = [{ number: 1, source_hash: "h1", texts: {} }, { number: 2, source_hash: "h2", texts: { "element:0.1": "Line one, tightened" } }];

it("G8 honours a valid older review version from the link", async () => {
  runtimeFixture.runtime = { comments: { review: { open: async () => ({ versions, marks: [] }) } } };
  setup({ target: { ...sampleRun.default, version: 1 }, mode: "structured" });
  await act(async () => {});
  expect(seen.hosts.at(-1)).toMatchObject({ initialVersion: 1 });
  expect(screen.queryByText(/Not in this mock-up/)).toBeNull();
});

it("G10 counts the text runs that differ between the two compared boards", async () => {
  runtimeFixture.runtime = { comments: { review: { open: async (path: string) => ({
    versions: path.includes("/c2/") ? versions : [versions[0]], marks: [] }) } } };
  setup({ mode: "structured" });
  fireEvent.click(screen.getByRole("button", { name: "Compare" }));
  await act(async () => {});
  expect(screen.getByText(/vs · 1 text change$/)).toBeTruthy();
  const left = screen.getByRole("combobox", { name: "Select left revision" }) as HTMLSelectElement;
  fireEvent.change(left, { target: { value: "c2@1" } });
  expect(screen.getByText(/vs · 0 text changes$/)).toBeTruthy();
});

it("a board's picture asks for its newest review version with its saved text edits", async () => {
  seen.saved = { path: "", versions: [{ number: 1, source_hash: "h1", texts: {} }, { number: 2, source_hash: "h2", texts: { "element:2": "Edited" } }], marks: [] };
  setup({ mode: "structured" });
  fireEvent.click(within(screen.getByTestId("pane-header")).getByRole("button", { name: "Canvas" }));
  const c3 = seen.requests.filter((r) => String(r.path).includes("/c3/agents-default")).at(-1);
  expect(c3).toMatchObject({ review: { version: 2, sourceHash: "h2" }, texts: [{ key: "element:2", text: "Edited" }] });
});

it("a phone picture reports its page height so pins land on it", () => {
  seen.html = "<p>page</p>";
  const { container } = setup();
  const frame = container.querySelector('.dr-tile[data-r="c2"] iframe') as HTMLIFrameElement;
  const { port1, port2 } = new MessageChannel();
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data: "lens-mockup-picker", source: frame.contentWindow, ports: [port2] }));
  });
  port1.postMessage({ type: "viewport", top: 0, height: 2400 });
  return new Promise<void>((resolve) => setTimeout(() => {
    expect(seen.heights.some(([key, h]) => key.includes("/c2/agents-default") && h === 2400)).toBe(true);
    resolve();
  }, 20));
});

it("under Note, a click on another board's picture makes it live and picks at the same point", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    { left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
  // T-1764: a wide pane, so the Canvas tiles hold the note card and Note stays on the Canvas.
  if (!globalThis.CSS?.escape) vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(2400);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(1600);
  const { container } = setup();
  fireEvent.keyDown(screen.getByTestId("design-run"), { key: "n" });
  fireEvent.click(container.querySelector('.dr-tile[data-r="c2"] .dr-frame')!, { clientX: 50, clientY: 25 });
  const host = seen.hosts.filter((h) => String(h.path).includes("/c2/")).at(-1);
  expect(host?.pickAt).toMatchObject({ x: 0.25, y: 0.25 });
});

// Tester HOLD r2 (99e88b715): his three probes, kept as regression tests.
const initialTarget={...sampleRun.default,version:1}
function twoVersions(){
 runtimeFixture.runtime={comments:{review:{open:async()=>({versions,marks:[]})}}}
}
it("historical v1 must not submit an unqualified approval of latest v2",async()=>{
 twoVersions()
 const onApprove=vi.fn(async()=>{})
 setup({target:initialTarget,mode:"structured",onApprove})
 await act(async()=>{})
 expect(seen.hosts.at(-1)).toMatchObject({initialVersion:1})
 fireEvent.click(within(screen.getByTestId("pane-header")).getByRole("button",{name:"Approve"}))
 const button=within(screen.getByRole("dialog")).queryByRole("button",{name:"Approve"})
 if(button)await act(async()=>{fireEvent.click(button)})
 expect(onApprove).not.toHaveBeenCalledWith("c3")
})
it("v1 target stays v1 in Canvas when v2 exists",async()=>{
 twoVersions()
 seen.saved={path:"",versions,marks:[]}
 setup({target:initialTarget,mode:"structured"})
 await act(async()=>{})
 expect(seen.hosts.at(-1)).toMatchObject({initialVersion:1})
 fireEvent.click(within(screen.getByTestId("pane-header")).getByRole("button",{name:"Canvas"}))
 await act(async()=>{})
 const c3=seen.requests.filter(r=>String(r.path).includes("/c3/agents-default")).at(-1)
 expect(c3?.review).toMatchObject({version:1})
})
it("v1 vs v1 has no text changes when the right target is historical",async()=>{
 twoVersions()
 setup({target:initialTarget,mode:"structured"})
 await act(async()=>{})
 fireEvent.click(screen.getByRole("button",{name:"Compare"}))
 await act(async()=>{})
 const left=screen.getByRole("combobox",{name:"Select left revision"})
 fireEvent.change(left,{target:{value:"c2@1"}})
 expect(seen.hosts.at(-1)).toMatchObject({initialVersion:1})
 const count=screen.getByText(/vs · .*text change/).textContent
 expect(count).toMatch(/0 text changes/)
})
