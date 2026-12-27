import { describe, expect, it } from "vitest";
import type { NexusMember } from "./model";
import { localOperatorSessionFolder } from "./operatorSessionFolder";

const owner = { gatewayUrl: "http://127.0.0.1:4100", agentId: "a_one", sessionId: "s_one" };
const member: NexusMember = {
  agentId: owner.agentId, sessionId: owner.sessionId, name: "One", agent: "claude",
  kind: "agent", role: null, currentWork: null, presence: "online",
};
const cwd = "/home/u/.nexus/agents/a_one/sessions/s_one";
const runtime = { agentId: owner.agentId, runtimeId: owner.sessionId, cwd };

describe("exact local session folder", () => {
  it("uses the reported local runtime folder, never an inferred path", () => {
    expect(localOperatorSessionFolder(owner, member, runtime)).toBe(cwd);
    expect(localOperatorSessionFolder(owner, member, { ...runtime, cwd: null })).toBeUndefined();
    expect(localOperatorSessionFolder(owner, member, { ...runtime, cwd: "relative" })).toBeUndefined();
  });

  it("takes a folder as Windows writes it, and no folder of another computer", () => {
    const at = (folder: string) => localOperatorSessionFolder(owner, member, { ...runtime, cwd: folder });
    expect(at("C:\\Users\\Ana\\.nexus\\s_one")).toBe("C:\\Users\\Ana\\.nexus\\s_one");
    expect(at("C:/Users/Ana/s_one")).toBe("C:/Users/Ana/s_one");
    expect(at("\\\\server\\share\\s_one")).toBeUndefined();
    expect(at("C:s_one")).toBeUndefined();
  });

  it("requires the exact agent and session at both roster and runtime", () => {
    expect(localOperatorSessionFolder(owner, { ...member, sessionId: "s_two" }, runtime)).toBeUndefined();
    expect(localOperatorSessionFolder(owner, member, { ...runtime, agentId: "a_two" })).toBeUndefined();
    expect(localOperatorSessionFolder(owner, member, { ...runtime, runtimeId: "s_two" })).toBeUndefined();
  });

  it("never treats a remote path as local, even for colliding IDs", () => {
    expect(localOperatorSessionFolder({ ...owner, gatewayUrl: "https://remote.example" }, member, runtime)).toBeUndefined();
    expect(localOperatorSessionFolder({ ...owner, node: "peer" }, member, runtime)).toBeUndefined();
    expect(localOperatorSessionFolder(owner, { ...member, remote: true }, runtime)).toBeUndefined();
    expect(localOperatorSessionFolder(owner, member, { ...runtime, node: "peer" })).toBeUndefined();
  });
});
