// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { useNamedProject } from "./namedProject";

afterEach(cleanup);

it("finds the project by its name with the cover that was chosen, and hears when another one is", async () => {
  let cover = "Sail";
  const project = () => ({ id: "p", name: "Harbour", status: "active", metadata: { cover } });
  const runtime = createTestRuntime({ projects: { list: async () => ({ projects: [project()] }), get: async () => ({ project: project(), resources: [], runtime_links: [] }) } } as never);
  function Shown({ name }: { name: string | null }) { const found = useNamedProject(name); return <output>{found ? found.cover : "none"}</output>; }
  const view = render(<LensRuntimeProvider runtime={runtime}><Shown name="Harbour" /></LensRuntimeProvider>);
  const says = () => screen.getByRole("status").textContent;
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  expect(says()).toBe("2");
  cover = "Peaks";
  await act(async () => { window.dispatchEvent(new CustomEvent(LENS_PROJECTS_REFRESH_EVENT)); await new Promise((done) => setTimeout(done, 0)); });
  expect(says()).toBe("5");
  view.rerender(<LensRuntimeProvider runtime={runtime}><Shown name="Radio" /></LensRuntimeProvider>);
  await act(async () => { await new Promise((done) => setTimeout(done, 0)); });
  expect(says()).toBe("none");
});
