import { describe, expect, it } from "vitest";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { resolveBriefPaneSessionId } from "./EgregoreBriefSurface";

describe("resolveBriefPaneSessionId", () => {
  it("prefers the brief surface session id over params and associations", () => {
    expect(
      resolveBriefPaneSessionId(
        pane({
          sessionId: "surface-session",
          params: { sessionId: "params-session" },
          associations: [
            { type: "session", sessionId: "associated-session", role: "observer" },
          ],
        }),
      ),
    ).toBe("surface-session");
  });

  it("uses params then session association for restored brief surfaces", () => {
    expect(
      resolveBriefPaneSessionId(
        pane({
          params: { sessionId: "params-session" },
          associations: [
            { type: "session", sessionId: "associated-session", role: "observer" },
          ],
        }),
      ),
    ).toBe("params-session");

    expect(
      resolveBriefPaneSessionId(
        pane({
          associations: [
            { type: "session", sessionId: "associated-session", role: "observer" },
          ],
        }),
      ),
    ).toBe("associated-session");
  });
});

function pane(patch: Partial<WorkbenchPane>): WorkbenchPane {
  return {
    active: true,
    chrome: "inspector",
    id: "brief",
    kind: "page",
    slot: "right",
    title: "Brief",
    ...patch,
  };
}
