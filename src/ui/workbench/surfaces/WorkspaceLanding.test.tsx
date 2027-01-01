// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceLanding } from "./WorkspaceLanding";
import { registerFirstChat } from "./firstChat";

const state = vi.hoisted(() => ({
  activate: vi.fn(),
  snapshot: { status: "idle" },
  enabled: true,
  listeners: new Set<() => void>(),
}));
vi.mock("@/ui/extensions/host", () => ({
  registeredExtensionsRevision: () => 0,
  subscribeRegisteredExtensions: () => () => {},
  registeredExtensionIsDisabled: () => !state.enabled,
  listRegisteredProjectIntegrations: () => state.enabled ? [{
    extension: { id: "lens.nexus" },
    integration: {
      id: "nexus", contract: "lens.project-nexus", version: 1,
      activation: {
        activate: state.activate,
        getSnapshot: () => state.snapshot,
        subscribe: (listener: () => void) => {
          state.listeners.add(listener);
          return () => { state.listeners.delete(listener); };
        },
      },
    },
  }] : [],
}));
vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({ useNavigationOptional: () => null, useNavigationOnPress: () => null }));

afterEach(() => {
  cleanup();
  state.enabled = true;
  state.snapshot = { status: "idle" };
  state.activate.mockClear();
});

it("activates Nexus without painting Projects before the first greeting", () => {
  render(<WorkspaceLanding />);
  expect(state.activate).toHaveBeenCalledOnce();
  expect(screen.queryByText("Projects")).toBeNull();
  act(() => {
    state.snapshot = { status: "loading" };
    state.listeners.forEach(listener => listener());
  });
  expect(screen.queryByText("Projects")).toBeNull();
  let dispose!: () => void;
  act(() => { dispose = registerFirstChat(() => <div>Hi, I’m Lens.</div>); });
  try {
    expect(screen.getByText("Hi, I’m Lens.")).toBeTruthy();
  } finally {
    act(() => { state.enabled = false; dispose(); });
  }
  expect(screen.getByText("Projects")).toBeTruthy();
});

it("keeps Projects available when Nexus activation fails", () => {
  state.snapshot = { status: "error" };
  render(<WorkspaceLanding />);
  expect(screen.getByText("Projects")).toBeTruthy();
  expect(state.activate).not.toHaveBeenCalled();
});
