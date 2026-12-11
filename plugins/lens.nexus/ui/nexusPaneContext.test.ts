import { assertPaneContextCompatible } from "@/ui/workbench/protocol/paneContextBinding";
import { exactAgentSideChatBinding } from "./exactAgentSideChat";
import { describe, expect, it } from "vitest";
import { nexusPaneContextFromParams } from "./nexusPaneContext";

describe("nexusPaneContextFromParams (params → context, no globals)", () => {
  it("thread → lens.plugins.nexus.thread subject", () => {
    expect(nexusPaneContextFromParams({ mode: "thread", target: "egregore-lens" })).toEqual({
      subject: { kind: "lens.plugins.nexus.thread", id: "egregore-lens", label: "egregore-lens" },
      purpose: "lens.auxiliary",
    });
  });
  it("dm → lens.plugins.nexus.dm subject", () => {
    expect(nexusPaneContextFromParams({ mode: "dm", target: "harbor" })?.subject.kind).toBe(
      "lens.plugins.nexus.dm",
    );
  });
  it("session → lens.plugins.nexus.agent subject (NOT thread)", () => {
    expect(nexusPaneContextFromParams({ mode: "session", target: "s1" })?.subject.kind).toBe(
      "lens.plugins.nexus.agent",
    );
  });
  it("local session with agentId keeps bare agentId; remote session qualifies with @node", () => {
    expect(
      nexusPaneContextFromParams({
        mode: "session",
        target: "kernel",
        agentId: "a_s_1234",
      }),
    ).toEqual({
      subject: {
        kind: "lens.plugins.nexus.agent",
        id: "a_s_1234",
        label: "kernel",
      },
      purpose: "lens.auxiliary",
    });
    expect(
      nexusPaneContextFromParams({
        mode: "session",
        target: "BuildboxCodex@remote-builder",
        agentId: "a_af48001a",
        node: " remote-builder ",
      }),
    ).toEqual({
      subject: {
        kind: "lens.plugins.nexus.agent",
        id: "a_af48001a@remote-builder",
        label: "BuildboxCodex@remote-builder",
      },
      purpose: "lens.auxiliary",
    });
    expect(
      nexusPaneContextFromParams({
        mode: "session",
        target: "Vertex@agent-box",
        agentId: "a_s_78fd6f5b@agent-box",
        node: "agent-box",
      })?.subject.id,
    ).toBe("a_s_78fd6f5b@agent-box");
  });
  it("follow-up: already-qualified peer id must agree with the exact chat binding", () => {
    const identity = {
      agentId: "a_fixture@peer",
      sessionId: "s_fixture",
      node: "peer",
      gatewayUrl: "http://127.0.0.1:2",
    };
    const paneContextBinding = nexusPaneContextFromParams({ ...identity, mode: "session", target: "Fixture@peer" });
    const chatBinding = exactAgentSideChatBinding(identity, "Fixture@peer");
    expect(() => assertPaneContextCompatible({ paneContextBinding, chatBinding })).not.toThrow();
  });

  it("no mode/target → undefined (contextual entry stays hidden)", () => {
    expect(nexusPaneContextFromParams({ mode: "thread" })).toBeUndefined();
    expect(nexusPaneContextFromParams({ target: "t" })).toBeUndefined();
    expect(nexusPaneContextFromParams({})).toBeUndefined();
    expect(nexusPaneContextFromParams({ mode: "unknown", target: "t" })).toBeUndefined();
  });
});
