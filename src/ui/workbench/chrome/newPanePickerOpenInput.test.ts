import { describe, expect, it } from "vitest";
import { newPanePickerOpenInput } from "./newPanePickerOpenInput";

describe("newPanePickerOpenInput", () => {
  it("carries the active main pane context into the picker", () => {
    const paneContextBinding = {
      subject: {
        kind: "lens.plugins.nexus.thread",
        id: "egregore-lens",
        label: "#egregore-lens",
      },
    };

    expect(newPanePickerOpenInput({ paneContextBinding })).toEqual({
      kind: "picker",
      title: "New pane",
      placement: "tab",
      regionAffinity: "right",
      paneContextBinding,
    });
  });

  it("carries the active main context scope into the picker", () => {
    const contextScopeBinding = {
      mode: "scope" as const,
      scope: { kind: "lens.project", id: "project-1" },
    };

    expect(newPanePickerOpenInput({ contextScopeBinding })).toEqual({
      kind: "picker",
      title: "New pane",
      placement: "tab",
      regionAffinity: "right",
      contextScopeBinding,
    });
  });

  it("does not invent context when the active main pane has none", () => {
    expect(newPanePickerOpenInput(null)).toEqual({
      kind: "picker",
      title: "New pane",
      placement: "tab",
      regionAffinity: "right",
    });
  });
});
