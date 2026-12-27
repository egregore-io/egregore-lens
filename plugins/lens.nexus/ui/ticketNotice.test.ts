import { describe, expect, it } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import { ticketNoticeLines, ticketNoticeSentAsPerson } from "./ticketNotice";

const chatPlane = createChatPlaneContract();
const rowsOf = (...bodies: string[]) => buildNexusChatContract({
  chatPlane, mode: "session", target: "auditor", operatorName: "Supervisor", inFlight: false, onSubmit: async () => {},
  rows: bodies.map((body, at): NexusConversationRow => ({
    key: `row-${at}`, author: "Supervisor", authorKind: "human", mine: true, presence: null, currentWork: null,
    body, when: 1765200000000 + at, sessionId: "s_auditor", tool: null,
  })),
}).core.transcript.rows.map((row) => row.kind === "message" ? [row.role, row.content] : [row.kind, ""]);

const told = (body: string) => `<nexus-batch>  <nexus id="m_1" from="lens.action-board" kind="notification" scope="dm" target="dm:s_auditor">${body}</nexus>\n</nexus-batch>`;

describe("a ticket the person closed", () => {
  it("is a quiet line in the chat, not a message of the person", () => {
    expect(rowsOf(told("You have 1 unread message(s) in your inbox: T-42 (Login (again)) was closed as Done by the user. No answer needed.")))
      .toEqual([["system", "You closed T-42 as Done"]]);
  });

  it("names every ticket in one notice", () => {
    expect(ticketNoticeLines("lens.action-board", "T-1 (a; b) was abandoned by the user. No answer needed.; T-2 was reopened by the user. No answer needed."))
      .toEqual(["You abandoned T-1", "You reopened T-2"]);
  });

  it("believes only the Action Board", () => {
    expect(ticketNoticeLines("peer", "T-1 was reopened by the user")).toEqual([]);
  });

  it("draws old ones that came in the person's name the same way, and keeps the typed note", () => {
    expect(rowsOf("Operator closed T-42 (Login (again)) as Done.\nNote: This is done right"))
      .toEqual([["system", "You closed T-42 as Done"], ["user", "This is done right"]]);
    expect(ticketNoticeSentAsPerson("Operator reopened T-42 (Login) (status: To do).")?.line).toBe("You reopened T-42");
    expect(ticketNoticeSentAsPerson("Operator abandoned T-42 (Login) (status: cancelled).")?.line).toBe("You abandoned T-42");
  });

  it("leaves what a person writes about it alone", () => {
    const typed = "why does it say Operator closed T-42 (Login) as Done.";
    expect(rowsOf(typed)).toEqual([["user", typed]]);
  });
});
