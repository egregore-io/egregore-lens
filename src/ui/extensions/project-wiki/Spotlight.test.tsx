// @vitest-environment jsdom
import {cleanup,render,screen,waitFor} from "@testing-library/react";
import {afterEach,it,expect,vi} from "vitest";
import {ProjectNerveCenterTab} from "../projects-dashboard/ProjectNerveCenterTab";

vi.mock("@/ui/extensions/host", async (load) => ({
  ...(await load<typeof import("@/ui/extensions/host")>()),
  listProjectDocs: async () => ({ docs: [], items: [] }),
  readProjectSections: async () => ({ sections: [] }),
  listProjectPageTemplates: async () => ({ templates: [] }),
  listProjectPageReads: async () => ({ reads: [] }),
}));
afterEach(cleanup);
it("presents the seven knowledge sections without operational work or close briefs", async () => {
  render(<ProjectNerveCenterTab layout="spotlight" projectId="p1" projectName="My project" nerveRoot="/private" target={{}} page={null}
    onTarget={vi.fn()} onPage={vi.fn()} onOpenDocumentTab={vi.fn()} onOpenFolder={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole("searchbox", {name:"Search pages"})).toBeTruthy());
  const library=screen.getByRole("region",{name:"Page collections"});
  for(const title of ["Plans","Specs","Briefs","Reports","Documents","Decisions","RCAs"]) {
    expect(library.textContent).toContain(title);
  }
  expect(document.body.textContent).not.toMatch(/close brief|waiting on you|active work|\/private/i);
});
