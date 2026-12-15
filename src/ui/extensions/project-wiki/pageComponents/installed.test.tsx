// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { parsePage } from "../pageFormat/parse";
import { ProjectPageBody } from "../ProjectPageRenderer";
import { ProjectPageComponentPalette } from "../ProjectPageComponentPalette";
import type { OwnedProjectIntegration } from "../../projects-dashboard/projectDependencyState";
import { createPageComponentRegistry, PageComponentRegistryProvider } from "./registry";
import { InstalledPageComponents } from "./installed";

const state = vi.hoisted(() => ({
  disabled: false, revision: 0, providers: [] as OwnedProjectIntegration[],
  links: vi.fn(() => ({ loaded: true, links: [{ id:"a", project_id:"p", kind:"nexus-agent", source:"local", target_id:"a" }] })),
  refresh: vi.fn(async () => []),
}));
vi.mock("@/ui/extensions/host", () => ({
  registeredExtensionsRevision: () => state.revision,
  registeredExtensionIsDisabled: () => state.disabled,
  listRegisteredProjectIntegrations: () => state.providers,
  subscribeRegisteredExtensions: () => () => {},
}));
vi.mock("../../projects-dashboard/useProjectLinkedFleet", () => ({ useProjectRuntimeLinkState: state.links }));
vi.mock("../ComponentProposal", () => ({ ComponentProposal: () => null }));
const provider = (): OwnedProjectIntegration => ({
  extension: {id: "lens.nexus", name: "Nexus"},
  integration: {
    id: "nexus", contract: "lens.project-nexus", version: 1,
    fleetDeclaration: {kinds:["nexus-agent"],label:"Agent"},
    fleet: {
      subscribe: () => () => {}, refresh: state.refresh,
      getSnapshot: () => [
        {linkId:"a",state:"online",activity:"working",label:"Timber"},
        {linkId:"b",state:"online",activity:"working",label:"Other project"},
      ],
    },
    pageComponents: [{id:"agent-activity",version:1,source:"fleet"}],
  },
} as unknown as OwnedProjectIntegration);
const tag = ":::lens.plugins.nexus.agent-activity";
const base = createPageComponentRegistry();
function draw(body = "version: 1", mode: "read" | "edit" = "read") {
  const {page} = parsePage(`---\nplugins: [lens.nexus]\n---\nBefore\n\n${tag}\n${body}\n:::\n\nAfter`);
  return <PageComponentRegistryProvider registry={base}><InstalledPageComponents>
    <ProjectPageBody page={page} nodes={page.nodes} projectId="p" pageSlug="example" pagePath="docs/example.md"
      mode={mode} blocks={[]} showComponents={false} renderMarkdown={text => <p>{text}</p>}/>
  </InstalledPageComponents></PageComponentRegistryProvider>;
}
afterEach(() => {cleanup();vi.clearAllMocks();state.providers=[];state.disabled=false;});
it("shows the exact project's live links and drops them on disable", () => {
  state.providers = [provider()];
  const {container,rerender} = render(draw());
  expect(state.links).toHaveBeenCalledWith("p");
  expect(container.textContent).toContain("Timber");
  expect(container.textContent).not.toContain("Other project");
  state.revision++;
  state.disabled = true;
  rerender(draw());
  expect(container.textContent).not.toContain("Timber");
  expect(container.textContent).toContain("After");
});
it("does not read when the manifest, source, capability, version or supported contract is absent", () => {
  for (const patch of [{pageComponents:[]},{fleetDeclaration:undefined},{fleet:undefined},{version:2},{contract:"another"}]) {
    const owned = provider();
    state.providers = [{...owned,integration:{...owned.integration,...patch}} as OwnedProjectIntegration];
    const {container,unmount} = render(draw());
    expect(container.textContent).toContain("After");
    expect(container.querySelector('[data-state=missing]')).toBeTruthy();
    unmount();
  }
  expect(state.links).not.toHaveBeenCalled();
});
it("refuses scope overrides, unsupported periods, and editor data reads", () => {
  state.providers = [provider()];
  for (const setting of ["project: other","period: 24h","limit: 21","state: running"]) {
    const view = render(draw("version: 1\n"+setting));
    expect(view.container.textContent).toContain("After");
    view.unmount();
  }
  render(draw("version: 1","edit"));
  expect(state.links).not.toHaveBeenCalled();
});
it("completes only declared plugin handles and validates the inserted Markdown", () => {
  state.providers = [provider()];
  const insert = vi.fn();
  render(<InstalledPageComponents><ProjectPageComponentPalette plugins={["lens.nexus"]} projectId="p"
    onInsert={insert} onAddPlugin={vi.fn()} onInsertSource={vi.fn()}/></InstalledPageComponents>);
  const search=screen.getByRole("searchbox");
  fireEvent.change(search,{target:{value:":::lens.plugins.nexus.agent"}});
  expect(screen.getByText(tag)).toBeTruthy();
  fireEvent.keyDown(search,{key:"Enter"});
  const source=insert.mock.calls[0][0].insertTemplate;
  expect(source).toContain(tag);
  expect(parsePage("---\nplugins: [lens.nexus]\n---\n"+source).errors).toEqual([]);
  expect(state.links).not.toHaveBeenCalled();
});
