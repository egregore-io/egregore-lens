// @vitest-environment jsdom
// `useProjectsListReader` (bundled-extension host door, C37 Projects view): a
// projects list reader bound to the runtime instance the hook resolved when it
// rendered. Calling it never re-resolves the global runtime, so a later
// installation of another runtime does not redirect it; with no runtime it is
// null (no read at all, never the global `listProjects`).
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestRuntime, installLensRuntime, LensRuntimeProvider } from "@/runtime";
import { useProjectsListReader, type ProjectsListReader } from "./extensionRuntime";

afterEach(cleanup);

function runtimeFor(name: string) {
  const list = vi.fn(async () => ({ projects: [{ id: name, name, created_at: 1, updated_at: 1, session_count: 0 }] }));
  return { runtime: createTestRuntime({ projects: { list } as never }), list };
}

const seen: Array<ProjectsListReader | null> = [];
function Probe() {
  seen.push(useProjectsListReader());
  return null;
}

describe("useProjectsListReader", () => {
  // First in this file: nothing has installed a runtime yet.
  it("is null with no runtime", () => {
    seen.length = 0;
    render(<Probe />);
    expect(seen.at(-1)).toBeNull();
  });

  it("reads exactly the runtime it was bound to, not a runtime installed later", async () => {
    const a = runtimeFor("A");
    const b = runtimeFor("B");
    seen.length = 0;
    render(
      <LensRuntimeProvider runtime={a.runtime}>
        <Probe />
      </LensRuntimeProvider>,
    );
    const reader = seen.at(-1)!;
    installLensRuntime(b.runtime);
    await expect(reader()).resolves.toMatchObject({ projects: [{ id: "A" }] });
    expect(a.list).toHaveBeenCalledTimes(1);
    expect(b.list).not.toHaveBeenCalled();
  });

  it("binds each of two simultaneous providers to its own runtime", async () => {
    const a = runtimeFor("A");
    const b = runtimeFor("B");
    seen.length = 0;
    render(
      <>
        <LensRuntimeProvider runtime={a.runtime}>
          <Probe />
        </LensRuntimeProvider>
        <LensRuntimeProvider runtime={b.runtime}>
          <Probe />
        </LensRuntimeProvider>
      </>,
    );
    const [readA, readB] = seen;
    await readA!();
    await readB!();
    expect(a.list).toHaveBeenCalledTimes(1);
    expect(b.list).toHaveBeenCalledTimes(1);
  });

  it("keeps its identity while the binding does, and changes with it", () => {
    const a = runtimeFor("A");
    const b = runtimeFor("B");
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
});
