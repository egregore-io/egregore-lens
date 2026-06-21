import { describe, expect, it } from "vitest";
import { pickLayoutCommands } from "./layoutCommands";
import type { LayoutPort } from "@/ports";

function fakePort(over: Partial<LayoutPort> = {}): LayoutPort {
  return {
    openSurface: () => "id",
    updateSurfaceParams: () => {},
    focusSurface: () => {},
    closeSurface: () => {},
    splitSurface: () => "id",
    floatSurface: () => {},
    openNativeSurfaceWindow: async () => {},
    ...over,
  } as unknown as LayoutPort;
}

describe("pickLayoutCommands", () => {
  it("maps the port's action callbacks by reference (no wrapping)", () => {
    const port = fakePort();
    const cmds = pickLayoutCommands(port);
    expect(cmds.openSurface).toBe(port.openSurface);
    expect(cmds.focusSurface).toBe(port.focusSurface);
    expect(cmds.closeSurface).toBe(port.closeSurface);
    expect(cmds.splitSurface).toBe(port.splitSurface);
    expect(cmds.floatSurface).toBe(port.floatSurface);
    expect(cmds.updateSurfaceParams).toBe(port.updateSurfaceParams);
    expect(cmds.openNativeSurfaceWindow).toBe(port.openNativeSurfaceWindow);
  });
});
