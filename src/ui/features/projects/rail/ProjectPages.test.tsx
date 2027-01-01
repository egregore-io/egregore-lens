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

it("unfolds the guides while somebody reads in them, with the chapters of the open one", () => {
  integrations.list = [];
  const open = vi.fn();
  const show = (section: string | null, name = "Lens") => (
    <ProjectPages projectId="p" projectName={name} place={{ tab: "nerve-center", page: null, section }} windowOwner="lens.projects"
      nerve={{ kinds: [] } as never} open={open} onMockups={() => {}} bandRef={{ current: null }} />
  );
  const view = render(show(null));
  expect(screen.queryByRole("button", { name: "Video editor" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Knowledge Base" }));
  expect(open).toHaveBeenLastCalledWith({ tab: "nerve-center", page: null, section: "knowledge-base/" });
  view.rerender(show("knowledge-base"));
  expect(screen.queryByRole("button", { name: "Video editor" })).toBeNull();
  expect(screen.getByRole("button", { name: "Knowledge Base" }).getAttribute("aria-current")).toBeNull();
  view.rerender(show("knowledge-base/lens/themes"));
  expect(screen.getByRole("button", { name: "Video editor" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Themes" }).getAttribute("aria-current")).toBe("page");
  fireEvent.click(screen.getByRole("button", { name: "Chats" }));
  expect(open).toHaveBeenLastCalledWith({ tab: "nerve-center", page: null, section: "knowledge-base/lens/chats" });
  view.rerender(show("knowledge-base/nexus/messages", "Nexus"));
  // Its documentation brings its own list of pages; the rail has the one line.
  expect(screen.getByRole("button", { name: "Knowledge Base" }).getAttribute("aria-current")).toBe("page");
  expect(screen.queryByRole("button", { name: "Proxy" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Video editor" })).toBeNull();
  view.rerender(show(null, "Harbour"));
  expect(screen.queryByRole("button", { name: "Knowledge Base" })).toBeNull();
});
