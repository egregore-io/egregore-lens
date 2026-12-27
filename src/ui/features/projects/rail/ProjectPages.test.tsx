// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const integrations = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("@/stores/extensions", async (original) => ({ ...await original<object>(), listRegisteredProjectIntegrations: () => integrations.list }));

import { ProjectPages } from "./ProjectPages";

afterEach(cleanup);

const page = (extension: string, id: string, label: string, extra = {}) => ({ extension: { id: extension }, integration: { id, projectTab: { label }, ...extra } });

it("lists what plugins bring into a project, and marks it also while another window of that plugin is open", () => {
  integrations.list = [page("acme.boards", "sketches", "Sketches"), page("acme.people", "people", "People", { projectManagerDeclaration: {} })];
  const open = vi.fn();
  const show = (tab: string | null, windowOwner: string | null) => (
    <ProjectPages projectId="p" projectName="Harbour" place={tab ? { tab: tab as never, page: null } : null} windowOwner={windowOwner}
      nerve={{ kinds: [] } as never} open={open} onMockups={() => {}} bandRef={{ current: null }} />
  );
  const view = render(show("overview", "lens.projects"));
  const line = () => screen.getByRole("button", { name: "Sketches" });
  const marked = () => !!line().closest("[aria-current]") || !!line().querySelector("[aria-current]");
  expect(screen.queryByRole("button", { name: "People" })).toBeNull();
  expect(marked()).toBe(false);
  fireEvent.click(line());
  expect(open).toHaveBeenCalledWith({ tab: "integration:acme.boards:sketches", page: null });
  view.rerender(show("integration:acme.boards:sketches", "lens.projects"));
  expect(marked()).toBe(true);
  view.rerender(show(null, "acme.boards"));
  expect(marked()).toBe(true);
  view.rerender(show(null, "acme.other"));
  expect(marked()).toBe(false);
});
