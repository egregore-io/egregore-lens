import { describe, expect, it } from "vitest";
import {
  isPanePickerEligible,
  panePickerOpenInput,
  registerPanePickerContribution,
  type PanePickerContribution,
} from "./panePickerContribution";
import type { ContextScopeBinding } from "./contextScopeBinding";
import type { PaneContextBinding } from "./paneContextBinding";

const projectScope: ContextScopeBinding = {
  mode: "scope",
  scope: { kind: "lens.project", id: "proj-1" },
};

const paneContext: PaneContextBinding = {
  subject: { kind: "lens.project", id: "proj-1" },
};

describe("context scope picker materialization", () => {
  it("materializes C16 pane context and C17 context scope without dropping placement", () => {
    const contribution: PanePickerContribution = {
      id: "explorer",
      owner: "core",
      title: "Files",
      description: "Browse files",
      open: {
        surfaceId: "explorer",
        defaultRegion: "right",
        defaultPlacement: "tab",
        paneContext: { source: "active" },
        contextScopeBinding: { source: "active" },
      },
    };

    const input = panePickerOpenInput(contribution, {
      sourcePaneId: "main",
      paneContextBinding: paneContext,
      contextScopeBinding: projectScope,
    });

    expect(input.paneContextBinding).toEqual(paneContext);
    expect(input.contextScopeBinding).toEqual(projectScope);
    expect(input.regionAffinity).toBe("right");
    expect(input.placement).toBe("tab");
  });

  it("keeps no-context opens independent", () => {
    const contribution: PanePickerContribution = {
      id: "logs",
      owner: "core",
      title: "Logs",
      description: "Inspect logs",
      open: { surfaceId: "logs" },
    };

    expect(panePickerOpenInput(contribution)).not.toHaveProperty(
      "contextScopeBinding",
    );
  });

  it("hides a context-scope-required contribution when no matching scope exists", () => {
    const contribution: PanePickerContribution = {
      id: "ctx-only",
      owner: "core",
      title: "Scoped files",
      description: "Scoped files",
      requiresContextScope: { modes: ["scope"] },
      open: {
        surfaceId: "explorer",
        contextScopeBinding: { source: "active" },
      },
    };

    expect(isPanePickerEligible(contribution, { sourcePaneId: "main" })).toBe(
      false,
    );
    expect(
      isPanePickerEligible(contribution, {
        sourcePaneId: "main",
        contextScopeBinding: projectScope,
      }),
    ).toBe(true);
  });

  it("throws when picker stamps conflicting C16 and C17 refs", () => {
    const contribution: PanePickerContribution = {
      id: "bad-context",
      owner: "core",
      title: "Bad",
      open: {
        surfaceId: "explorer",
        paneContext: {
          source: "static",
          value: { subject: { kind: "egregore.session", id: "session-b" } },
        },
        contextScopeBinding: {
          source: "static",
          value: {
            mode: "fixed",
            target: { kind: "egregore.session", id: "session-a" },
          },
        },
      },
    };

    expect(() =>
      panePickerOpenInput(contribution, { sourcePaneId: "main" }),
    ).toThrow(/contextScopeBinding/);
  });

  it("rejects invalid context scope requirements and open specs at registration", () => {
    expect(() =>
      registerPanePickerContribution({
        id: "bad-scope-req",
        owner: "core",
        title: "Bad",
        requiresContextScope: { modes: ["bogus"] as never },
        open: { surfaceId: "explorer" },
      }),
    ).toThrow(/contextScope/i);

    expect(() =>
      registerPanePickerContribution({
        id: "bad-scope-open",
        owner: "core",
        title: "Bad",
        open: {
          surfaceId: "explorer",
          contextScopeBinding: { source: "static", value: new Date() } as never,
        },
      }),
    ).toThrow(/contextScope/i);
  });
});
