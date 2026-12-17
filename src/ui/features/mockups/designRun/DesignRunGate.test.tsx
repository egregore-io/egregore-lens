// @vitest-environment jsdom
// Tester's T-1561 gate probes (HOLD at 4872b1821), kept as regression tests. Only unused imports were trimmed for tsc.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import { DesignRunView, type DesignRunHeader, type DesignRunViewProps } from "./DesignRunView";
import type { DesignRunSelection } from "./designRunModel";
import { sampleRun } from "./designRunTestRun";

// The live board and previews need Electron guests; their own tests cover them.
// hostHeader.owner, when set, is the owner chip the live board reports through onHeaderChange.
const hostHeader = vi.hoisted(() => ({ owner: null as null | string, saved: null as null | Record<string, unknown> }));
vi.mock("../MockupReviewHost", async () => {
  const { useEffect } = await import("react");
  return {
    MockupReviewHost: (props: {
      path: string;
      boardLabel?: React.ReactNode;
      initialNotesOpen?: boolean;
      onHeaderChange?: (state: unknown) => void;
      onFileChange?: (path: string, file: never) => void;
    }) => {
      const { onHeaderChange, onFileChange, path } = props;
      useEffect(() => {
        if (hostHeader.owner) onHeaderChange?.({ ownerControl: <button type="button">{hostHeader.owner}</button> });
      }, [onHeaderChange]);
      useEffect(() => {
        if (hostHeader.saved) onFileChange?.(path, hostHeader.saved as never);
      }, [onFileChange, path]);
      return (
        <div data-testid="live-board" data-path={props.path} data-notes-open={String(Boolean(props.initialNotesOpen))}>
          {props.boardLabel}
        </div>
      );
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
  previewKey: (path: string) => path,
  useBoardPreview: () => ({ src: null, failed: false }),
}));

function setup(overrides: Partial<DesignRunViewProps> = {}) {
  const selections: DesignRunSelection[] = [];
  const props: DesignRunViewProps = {
    run: sampleRun,
    root: "/w/nexus-mockups",
    manifestPath: "/w/nexus-mockups/design-run.json",
    target: null,
    lastSelection: null,
    onSelectionChange: (sel) => selections.push(sel),
    mode: "canvas",
    onModeChange: () => undefined,
    ...overrides,
  };
  // G1: the run's header controls are drawn by the pane header (MockupsSurface); this stands in for it.
  function Pane(extra: Partial<DesignRunViewProps>) {
    const [h, setH] = useState<DesignRunHeader | null>(null);
    return (
      <>
        {h ? (
          <div data-testid="pane-header">
            <button type="button" aria-label="Navigator" aria-pressed={h.navOpen} onClick={h.onToggleNav} />
            <h1>{h.title}</h1>
            <span>{h.ticket}</span>
            <button type="button" aria-label="Canvas" aria-pressed={h.mode === "canvas"} onClick={() => h.onMode("canvas")} />
            <button type="button" aria-label="Structured" aria-pressed={h.mode === "structured"} onClick={() => h.onMode("structured")} />
            <button type="button" aria-label="Notes" aria-pressed={h.notesOpen} onClick={h.onToggleNotes}>{h.openNotes || ""}</button>
            <button type="button" aria-label={h.approved ? "Approved" : "Approve"} onClick={h.onApprove} />
            <button type="button" aria-label="Version history" onClick={h.onHistory} />
            <button type="button" aria-label={h.branchLabel} onClick={h.onBranch} />
          </div>
        ) : null}
        <DesignRunView {...props} {...extra} onHeaderChange={setH} />
      </>
    );
  }
  const view = render(<Pane />);
  const rerender = (next: Partial<DesignRunViewProps>) => view.rerender(<Pane {...next} />);
  return { ...view, rerender, props, selections, last: () => selections.at(-1) };
}

afterEach(() => {
  cleanup();
  hostHeader.owner = null;
  hostHeader.saved = null;
  runtimeFixture.runtime = null;
});

// Reproduction using the candidate's component harness; sampleRun C3 lacks Home.
it("G9 keeps the absent C3 tile on Home",()=>{
 const {container}=setup({target:{...sampleRun.default,revision:'c2',screen:'home'}})
 expect(container.querySelector('.dr-tile[data-r="c2"]')).toBeTruthy()
 expect(container.querySelector('.dr-tile[data-r="c3"]')?.textContent).toContain('Not in C3')
})
it("6.1 limits the approval sheet to the screens covered by C3",()=>{
 setup({onApprove:async()=>{}})
 fireEvent.click(screen.getByRole('button',{name:'Approve'}))
 expect(screen.getByText(/Approve all/).textContent).not.toContain('all 3 screens')
})
it("G5 provides a ticket selection action for a ticketless direct link",()=>{
 const {ticket,...rest}=sampleRun
 setup({run:rest,approveUnavailable:'This mock-up names no ticket to record approval on.'})
 fireEvent.click(screen.getByRole('button',{name:'Approve'}))
 expect(document.querySelector('form')?.querySelector('select,input,button:not([disabled])')).toBeTruthy()
})
const versions=[{number:1,source_hash:'h1',texts:{}},{number:2,source_hash:'h2',texts:{'element:0.1':'Line one, tightened'}}]
it("G8 refuses missing review version 999",async()=>{
 runtimeFixture.runtime={comments:{review:{open:async()=>({versions,marks:[]})}}}
 const target={...sampleRun.default,version:999}
 setup({target,mode:'structured'})
 await act(async()=>{})
 expect(screen.queryByText(/Not in this mock-up/i)).toBeTruthy()
})
it("G10 allows the reviewer to choose both review versions",async()=>{
 runtimeFixture.runtime={comments:{review:{open:async()=>({versions,marks:[]})}}}
 const mockupOpen=vi.fn(async()=>({token:'t',url:'https://lens-mockups.invalid/x/revisions/c2/agents.html',partition:'lens-mobile'}))
 ;(window as any).lensElectron={mockupOpen,mockupClose:vi.fn(async()=>null)}
 try{
  setup({mode:'structured'})
  fireEvent.click(screen.getByRole('button',{name:'Compare'}))
  await screen.findByTestId('mobile-frame')
  expect(mockupOpen).toHaveBeenCalledWith(expect.objectContaining({review:{version:2,sourceHash:'h2'}}))
  const options=Array.from((screen.getByRole('combobox',{name:'Select left revision'}) as HTMLSelectElement).options,o=>o.text)
  expect(options.filter(v=>v.includes('C2'))).toHaveLength(2)
 }finally{delete (window as any).lensElectron}
})
