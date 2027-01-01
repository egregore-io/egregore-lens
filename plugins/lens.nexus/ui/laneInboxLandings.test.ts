// Where a Nexus delivery arrived. A delivery draws no row in an
// agent's conversation; the contract build records the drawn message row it
// arrived at, for the inbox's quiet gutter mark and its "show in
// conversation".
import { describe, expect, it } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";

const ME = "s_coordinator";
const dm = (id: string) => `<nexus from="inspector" kind="agent" scope="dm" id="${id}" target="dm:${ME}">hi</nexus>`;
const row = (key: string, body: string, extra: Partial<NexusConversationRow> = {}): NexusConversationRow =>
  ({ key, author: "Principal One", authorKind: "human", sessionId: ME, mine: true, when: 1, body, ...extra });
const said = (key: string) => row(key, "I am on it.", { mine: false, author: "coordinator", authorKind: "claude" });
const tool = (key: string) => row(key, "", { mine: false, author: "coordinator", authorKind: "claude", tool: { id: key, name: "Bash", status: "done", args: "{}", result: "" } });
const hiddenGap = () => row("raw-gap", "Saved evidence", { authorKind: "evidence", gapBefore: true });

function landings(rows: NexusConversationRow[]) {
  const found = new Map<string, string>();
  const contract = buildNexusChatContract({
    chatPlane: createChatPlaneContract(), mode: "session", target: "coordinator", operatorName: "Principal One",
    rows, inFlight: false, onSubmit: async () => {}, landings: found,
  });
  return { found, drawn: contract.core.transcript.rows.map((candidate) => candidate.id) };
}

describe("where a delivery arrived", () => {
  it("does not leave a trailing separator or land an inbox-only delivery on a hidden record gap", () => {
    const { found, drawn } = landings([said("m1"), hiddenGap(), row("d1", dm("m_1"))]);
    expect(drawn).toEqual(["m1"]);
    expect(found.get("d1")).toBe("m1");
  });

  it("defers a hidden record gap to the next visible turn and skips the divider as a landing", () => {
    const { found, drawn } = landings([said("m1"), hiddenGap(), row("d1", dm("m_1")), said("m2")]);
    expect(drawn).toEqual(["m1", "nexus-history-gap:m2", "m2"]);
    expect(found.get("d1")).toBe("m2");
  });

  it("places the deferred gap before the person's visible text after a delivery", () => {
    const { found, drawn } = landings([said("m1"), hiddenGap(), row("d1", `${dm("m_1")}\nPlease check.`)]);
    expect(drawn).toEqual(["m1", "nexus-history-gap:d1", "d1:typed"]);
    expect(found.get("d1")).toBe("d1:typed");
  });

  it("draws nothing for the delivery and lands it on the next message row (past a tool group)", () => {
    const { found, drawn } = landings([said("a"), row("d1", dm("m_1")), row("d2", dm("m_2")), tool("t1"), said("b")]);
    expect(drawn).not.toContain("d1");
    expect(drawn).not.toContain("d2");
    expect(found.get("d1")).toBe("b");
    expect(found.get("d2")).toBe("b");
  });

  it("at the end of the lane, lands on the last message row before it", () => {
    expect(landings([said("a"), row("d1", dm("m_1"))]).found.get("d1")).toBe("a");
  });

  it("during work, lands on the line it has in the conversation itself", () => {
    const { found, drawn } = landings([said("a"), tool("t1"), row("d1", dm("m_1"))]);
    expect(drawn).toContain(found.get("d1"));
    expect(found.get("d1")).toBe("d1:incoming:0");
  });

  it("with the person's own text after it, lands on that text", () => {
    expect(landings([row("d1", `${dm("m_1")}\ncan you look?`), said("b")]).found.get("d1")).toBe("d1:typed");
  });

  it("only in an agent's session lane", () => {
    const found = new Map<string, string>();
    buildNexusChatContract({
      chatPlane: createChatPlaneContract(), mode: "thread", target: "Nexus", operatorName: "Principal One",
      rows: [row("d1", dm("m_1"))], inFlight: false, onSubmit: async () => {}, landings: found,
    });
    expect(found.size).toBe(0);
  });
});
