// @vitest-environment jsdom
// `useOpenDecisionsReader` (bundled-extension host door, C35/C43 Needs you):
// a reader of the first page of OPEN decisions bound to the runtime instance
// the hook resolved when it rendered. It sends `{project_id?, state: "open",
// limit}` and nothing else (never a cursor). Calling it never re-resolves the
// global runtime, so a runtime installed later cannot answer it; with no
// runtime it is null.
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, installLensRuntime, LensRuntimeProvider } from "@/runtime";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { useOpenDecisionsReader, type OpenDecisionsReader } from "./extensionRuntime";

afterEach(cleanup);

const EMPTY_PAGE = { decisions: [], counts: { open: 0, decided: 0, withdrawn: 0 }, has_more: false, next_cursor: null };

function runtimeFor(open: number) {
  const listDecisions = vi.fn(async () => ({ ...EMPTY_PAGE, counts: { open, decided: 0, withdrawn: 0 } }));
  return { runtime: createTestRuntime({ actionItems: { listDecisions } as never }), listDecisions };
}

const seen: Array<OpenDecisionsReader | null> = [];
function Probe() {
  seen.push(useOpenDecisionsReader());
  return null;
}

describe("useOpenDecisionsReader", () => {
  // First in this file: nothing has installed a runtime yet.
  it("is null with no runtime", () => {
    seen.length = 0;
    render(<Probe />);
    expect(seen.at(-1)).toBeNull();
  });

  it("sends exactly the open first page for a scope, never a cursor", async () => {
    const a = runtimeFor(2);
    seen.length = 0;
    render(
      <LensRuntimeProvider runtime={a.runtime}>
        <Probe />
      </LensRuntimeProvider>,
    );
    const reader = seen.at(-1)!;
    await reader({ projectId: null }, 5);
    await reader({ projectId: "p1" }, 5);
    expect(a.listDecisions.mock.calls).toEqual([
      [{ state: "open", limit: 5 }],
      [{ project_id: "p1", state: "open", limit: 5 }],
    ]);
  });

  it("reads exactly the runtime it was bound to, not a runtime installed later", async () => {
    const a = runtimeFor(1);
    const b = runtimeFor(9);
    seen.length = 0;
    render(
      <LensRuntimeProvider runtime={a.runtime}>
        <Probe />
      </LensRuntimeProvider>,
    );
    const reader = seen.at(-1)!;
    installLensRuntime(b.runtime);
    await expect(reader({ projectId: null }, 5)).resolves.toMatchObject({ counts: { open: 1 } });
    expect(a.listDecisions).toHaveBeenCalledTimes(1);
    expect(b.listDecisions).not.toHaveBeenCalled();
  });

  it("keeps its identity while the binding does, and changes with it", () => {
    const a = runtimeFor(1);
    const b = runtimeFor(1);
    seen.length = 0;
    const view = render(
      <LensRuntimeProvider runtime={a.runtime}>
        <Probe />
      </LensRuntimeProvider>,
    );
    view.rerender(
      <LensRuntimeProvider runtime={a.runtime}>
        <Probe />
      </LensRuntimeProvider>,
    );
    expect(seen[1]).toBe(seen[0]);
    view.rerender(
      <LensRuntimeProvider runtime={b.runtime}>
        <Probe />
      </LensRuntimeProvider>,
    );
    expect(seen[2]).not.toBe(seen[0]);
  });

  it("reaches projects.action_decisions_list with only its own fields through the real binding", async () => {
    const backend = createFakeActionItemsBackend();
    backend.install();
    try {
      backend.seedDecision({ title: "Ship it?", project_id: "p1" });
      seen.length = 0;
      render(
        <LensRuntimeProvider runtime={createTestRuntime({ actionItems: domainActionItemsRuntime() })}>
          <Probe />
        </LensRuntimeProvider>,
      );
      const result = await seen.at(-1)!({ projectId: "p1" }, 5);
      expect(result.counts.open).toBe(1);
      expect(backend.state.calls).toEqual([
        { command: "projects.action_decisions_list", args: { project_id: "p1", state: "open", limit: 5 } },
      ]);
    } finally {
      delete window.lensElectron;
    }
  });
});
