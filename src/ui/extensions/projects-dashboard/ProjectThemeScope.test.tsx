// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createPortal } from "react-dom";
import { LensRuntimeProvider } from "@/runtime";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { ThemeScope, useThemeScopeProps } from "@/ui/design/ThemeScope";
import { DialogFrame } from "@/ui/design/patterns/frames/DialogFrame";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays/Popover";
import { PhoneSheet } from "@/ui/design/primitives/PhoneSheet";
import { ProjectThemeScope } from "./ProjectThemeScope";

afterEach(cleanup);
function Target({ name }: { name: string }) {
  return <div data-testid={name} {...useThemeScopeProps()} />;
}
function detail(id: string, accent: string) {
  return { project: { id, metadata: { appearance: {
    defaults: { accent, finish: "Glass" },
    board: { layout: "compact", accent: "Inherit", finish: "Outline" },
  } } } };
}
function change(id: string) {
  window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT, { detail: { id } }));
}
const scope = (id: string) => screen.getByTestId(id).dataset.pcAccent;

it("keeps two projects isolated across portals, updates in place and retires the last subscriber", async () => {
  let accent = "Blue";
  const get = vi.fn(async (id: string) => detail(id, id === "a" ? accent : "Gold"));
  const runtime = createTestRuntime({ projects: { get } } as never);
  const { unmount } = render(<LensRuntimeProvider runtime={runtime}>
    <ProjectThemeScope projectId="a" tab="board">
      {createPortal(<DialogFrame title="A">
        <Popover open><PopoverTrigger>Menu</PopoverTrigger>
          <PopoverContent data-testid="nested"><input defaultValue="Draft" /></PopoverContent>
        </Popover>
      </DialogFrame>, document.body)}
    </ProjectThemeScope>
    <ProjectThemeScope projectId="a"><Target name="default" /></ProjectThemeScope>
    <ProjectThemeScope projectId="b"><Target name="other" /></ProjectThemeScope>
  </LensRuntimeProvider>);
  await waitFor(() => expect(scope("nested")).toBe("Blue"));
  expect(screen.getByRole("dialog", { name: "A" }).dataset.pcFinish).toBe("Outline");
  expect(screen.getByTestId("default").dataset.pcFinish).toBe("Glass");
  expect(get).toHaveBeenCalledTimes(2);
  const input = screen.getByDisplayValue("Draft");
  accent = "Green";
  act(() => change("a"));
  await waitFor(() => expect(scope("nested")).toBe("Green"));
  expect(screen.getByDisplayValue("Draft")).toBe(input);
  expect(scope("other")).toBe("Gold");
  expect(get).toHaveBeenCalledTimes(3);
  unmount();
  change("a");
  expect(get).toHaveBeenCalledTimes(3);
});

it("ignores stale replies, clears missing targets and refuses mismatched projects", async () => {
  let resolve!: (data: ReturnType<typeof detail>) => void;
  const get = vi.fn(async (id: string) => detail(id, "Gold"))
    .mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const runtime = createTestRuntime({ projects: { get } } as never);
  const view = (id: string | null) => <LensRuntimeProvider runtime={runtime}>
    <ProjectThemeScope projectId={id}><Target name="target" /></ProjectThemeScope>
  </LensRuntimeProvider>;
  const { rerender } = render(view("a"));
  act(() => change("a"));
  await waitFor(() => expect(scope("target")).toBe("Gold"));
  await act(async () => resolve(detail("a", "Blue")));
  expect(scope("target")).toBe("Gold");
  get.mockResolvedValueOnce(detail("wrong", "Blue"));
  await act(async () => change("a"));
  expect(scope("target")).toBeUndefined();
  rerender(view("b"));
  await waitFor(() => expect(scope("target")).toBe("Gold"));
  rerender(view(null));
  expect(scope("target")).toBeUndefined();
});

it("carries a plugin variant through a phone portal without changing global chrome", () => {
  render(<ThemeScope value={{ "data-audio-theme": "studio" }}>
    <PhoneSheet label="Sample" onClose={() => {}}>
      <ThemeScope value={null}><Target name="neutral" /></ThemeScope>
    </PhoneSheet>
  </ThemeScope>);
  expect(screen.getByRole("dialog").dataset.audioTheme).toBe("studio");
  expect(screen.getByTestId("neutral").dataset.audioTheme).toBeUndefined();
  expect(document.body.dataset.audioTheme).toBeUndefined();
});

it("follows a loaded Lens design live without overriding an explicit project tab or refetching", async () => {
  const get = vi.fn(async (id: string) => {
    const record = detail(id, "Green");
    Object.assign(record.project.metadata.appearance.board, { design: "starlight" });
    return record;
  });
  const runtime = createTestRuntime({ projects: { get } } as never);
  const root = document.documentElement;
  const prior = root.dataset.lensTheme;
  try {
    root.dataset.lensTheme = "obsidian-prism";
    render(<LensRuntimeProvider runtime={runtime}>
      <ProjectThemeScope projectId="one" tab="board"><Target name="locked" /></ProjectThemeScope>
      <ProjectThemeScope projectId="one">{createPortal(<Target name="portal" />, document.body)}</ProjectThemeScope>
    </LensRuntimeProvider>);
    const design = (id: string) => screen.getByTestId(id).dataset.pcDesign;
    await waitFor(() => expect(design("portal")).toBe("starlight"));
    root.dataset.lensTheme = "obsidian-deco";
    await waitFor(() => expect(design("portal")).toBe("deco"));
    expect(design("locked")).toBe("starlight");
    delete root.dataset.lensTheme;
    await waitFor(() => expect(design("portal")).toBe("starlight"));
    expect(get).toHaveBeenCalledTimes(1);
  } finally {
    cleanup();
    if (prior === undefined) delete root.dataset.lensTheme;
    else root.dataset.lensTheme = prior;
  }
});
