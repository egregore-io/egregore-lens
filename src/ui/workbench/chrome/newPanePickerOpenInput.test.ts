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

  it("derives a fixed context scope from the active main session", () => {
    expect(
      newPanePickerOpenInput({
        sessionId: "session-1",
      }),
    ).toEqual({
      kind: "picker",
      title: "New pane",
      placement: "tab",
      regionAffinity: "right",
      contextScopeBinding: {
        mode: "fixed",
        target: { kind: "egregore.session", id: "session-1" },
      },
    });
  });

  it("derives a fixed context scope from the active main chat binding", () => {
    expect(
      newPanePickerOpenInput({
        chatBinding: {
          resolverId: "chat",
          target: { kind: "session", id: "session-2" },
          bindingRef: {
            subject: { kind: "egregore.session", id: "session-2" },
          },
        },
      }),
    ).toEqual({
      kind: "picker",
      title: "New pane",
      placement: "tab",
      regionAffinity: "right",
      contextScopeBinding: {
        mode: "fixed",
        target: { kind: "egregore.session", id: "session-2" },
      },
    });
  });

  it("keeps explicit context scope ahead of the active main session", () => {
    const contextScopeBinding = {
      mode: "scope" as const,
      scope: { kind: "lens.project", id: "project-1" },
    };

    expect(
      newPanePickerOpenInput({
        sessionId: "session-1",
        contextScopeBinding,
      }),
    ).toEqual({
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
