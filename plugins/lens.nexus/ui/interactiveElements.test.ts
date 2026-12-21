import { describe, expect, it } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { INTERACTIVE_ELEMENT_ID_KEY, INTERACTIVE_REFERENCE_LABEL_KEY } from "@/ui/features/chat/interactive/InteractiveElementFrame";
import { formatAnswersMessage, formatDeclineMessage, formatQuestionThreadMessage, readAskUserToolCall, type AskUserAnswers } from "@/ui/features/chat/askUser/askUserModel";
import { buildNexusChatContract, type NexusConversationRow } from "./chatContract";
import {
  NEXUS_INTERACTIVE_ELEMENT_KIND,
  NEXUS_INTERACTIVE_REFERENCE_KIND,
  projectNexusInteractive,
} from "./interactiveElements";

const ARGS = {
  questions: [
    { id: "widgets", header: "Widgets", question: "Which widgets?", options: [{ label: "All (Recommended)" }, { label: "Core" }] },
    { id: "layouts", header: "Layouts", question: "Which layouts?", multiSelect: true, options: [{ label: "Bento" }, { label: "Rail" }] },
  ],
};
const RESULT = JSON.stringify({ status: "pending", set_id: "ask_0123456789ab", question_ids: ["widgets", "layouts"], expires_at: null });
const SET = readAskUserToolCall({ args: ARGS, result: RESULT, status: "done" })!;

function row(partial: Partial<NexusConversationRow> & { key: string }): NexusConversationRow {
  return {
    author: "coordinator",
    authorKind: "claude",
    sessionId: "s_coordinator",
    mine: false,
    when: 1000,
    body: "",
    ...partial,
  };
}

function askRow(key = "tool-1", name = "mcp__lens__lens_ask_user", status = "completed") {
  return row({ key, tool: { id: `toolu_${key}`, name, status, args: JSON.stringify(ARGS), result: RESULT } });
}

describe("Nexus interactive element projection", () => {
  it("reads a completed lens_ask_user row of this agent as a question set", () => {
    for (const name of ["mcp__lens__lens_ask_user", "lens/lens_ask_user", "lens_ask_user"]) {
      const projection = projectNexusInteractive([askRow("t", name)]);
      expect(projection.elements.map((element) => element.id)).toEqual(["ask_0123456789ab"]);
      expect(projection.rowRoles.get("t")).toMatchObject({ kind: "element", elementId: "ask_0123456789ab" });
    }
  });

  it("leaves running, failed, invalid and foreign tool rows as ordinary tool chips", () => {
    const projection = projectNexusInteractive([
      askRow("running", "mcp__lens__lens_ask_user", "running"),
      askRow("failed", "mcp__lens__lens_ask_user", "error"),
      askRow("other-status", "lens_ask_user", "failed"),
      row({ key: "invalid", tool: { id: "x", name: "lens_ask_user", status: "done", args: "{\"questions\":[]}", result: RESULT } }),
      row({ key: "other", tool: { id: "y", name: "AskUserQuestion", status: "done", args: JSON.stringify(ARGS), result: RESULT } }),
    ]);
    expect(projection.elements).toEqual([]);
    expect(projection.rowRoles.size).toBe(0);
  });

  it("accepts the same questions and mode directly in an agent message", () => {
    const body = JSON.stringify({ set_id: "project-menu", mode: "sterile", ...ARGS });
    const projection = projectNexusInteractive([
      row({ key: "mine", mine: true, body }),
      row({ key: "private-thought", channel: "reasoning", body }),
      row({ key: "agent-m", body }),
      row({ key: "duplicate", body }),
      row({ key: "raw", messageId: "m_raw", body: JSON.stringify(ARGS) }),
      row({ key: "bad-id", body: JSON.stringify({ set_id: 12, ...ARGS }) }),
      row({ key: "bad-content", body: JSON.stringify({ questions: null }) }),
      row({ key: "bad-json", body: '{"questions": [' }),
    ]);
    expect(projection.elements.map(e => [e.id, e.set.mode, e.rowKey])).toEqual([
      ["project-menu", "sterile", "agent-m"], ["m_raw", "interactive", "raw"],
    ]);
    expect([...projection.rowRoles.keys()]).toEqual(["agent-m", "raw"]);
  });

  it("unwraps the MCP text result as delivered by tool transports", () => {
    const ask = askRow();
    ask.tool!.result = JSON.stringify({ content: [{ type: "text", text: RESULT }] });
    expect(projectNexusInteractive([ask]).elements[0]?.id).toBe(SET.setId);
    ask.tool!.result = JSON.stringify({ isError: true, content: [{ type: "text", text: RESULT }] });
    expect(projectNexusInteractive([ask]).elements).toEqual([]);
  });

  it("recognizes a gateway placeholder only when the receipt identifies this tool", () => {
    const ask = askRow("anonymous", "tool");
    expect(projectNexusInteractive([ask]).elements).toEqual([]);
    ask.tool!.result = JSON.stringify({ ...JSON.parse(RESULT), tool: "lens_ask_user" });
    expect(projectNexusInteractive([ask]).elements[0]?.id).toBe(SET.setId);
  });

  it("groups user discussions and successful agent replies by their exact question", () => {
    const body = formatQuestionThreadMessage(SET, SET.questions[1]!, "What about wide screens?");
    const args = { set_id: SET.setId, question_id: "layouts", text: "Rail fits wide screens." };
    const reply = (key: string, questionId: string, resultId = questionId, status = "done") => row({
      key, tool: { id: key, name: "mcp__lens__lens_reply_to_question", status,
        args: JSON.stringify({ ...args, question_id: questionId }),
        result: JSON.stringify([{ type: "text", text: JSON.stringify({ status: "shown", set_id: SET.setId, question_id: resultId }) }]) },
    });
    const projection = projectNexusInteractive([
      askRow(), row({ key: "user", mine: true, body }), reply("wrong-id", "widgets", "layouts"),
      reply("missing", "foreign"), reply("running", "layouts", "layouts", "running"), reply("agent", "layouts"),
      row({ key: "other-session", mine: true, body, sessionId: "different" }),
    ]);
    const element = projection.elements[0]!;
    expect(element.threads).toEqual({ layouts: [
      { rowKey: "user", mine: true, text: "What about wide screens?" },
      { rowKey: "agent", mine: false, text: args.text },
    ] });
    expect(element.resolution).toBeNull();
    expect([...projection.rowRoles.keys()]).toEqual(["tool-1", "user", "agent"]);
  });

  it("keeps a tagged assistant discussion under its question without resolving it", () => {
    const body = formatQuestionThreadMessage(SET, SET.questions[0]!, "Core starts with four.");
    const projection = projectNexusInteractive([askRow(), row({ key: "assistant-reply", body })]);
    expect(projection.elements[0]?.threads.widgets).toEqual([
      { rowKey: "assistant-reply", mine: false, text: "Core starts with four." },
    ]);
    expect(projection.elements[0]?.resolution).toBeNull();
  });

  it("resolves a set only from the user's own marker message, keeping the first", () => {
    const answers = formatAnswersMessage(SET, { widgets: "Core", layouts: ["Rail"], stray: "x" });
    const projection = projectNexusInteractive([
      askRow(),
      row({ key: "agent-echo", body: answers }),
      row({ key: "user-plain", mine: true, body: "Widgets: Core (typed by hand)" }),
      row({ key: "user-answers", mine: true, when: 2000, body: answers }),
      row({ key: "user-decline", mine: true, when: 3000, body: formatDeclineMessage(SET) }),
    ]);
    expect(projection.elements[0]!.resolution).toEqual({ status: "accept", answers: { widgets: "Core", layouts: ["Rail"] }, at: 2000 });
    expect(projection.rowRoles.has("agent-echo")).toBe(false);
    expect(projection.rowRoles.has("user-plain")).toBe(false);
    expect(projection.rowRoles.get("user-answers")).toMatchObject({ kind: "reference", label: "Answers sent" });
    expect(projection.rowRoles.has("user-decline")).toBe(false);
  });

  it("keeps a set pending while ordinary messages continue", () => {
    const projection = projectNexusInteractive([
      askRow(),
      row({ key: "u1", mine: true, body: "Hold on, one more thing first" }),
      row({ key: "a1", body: "Sure, go ahead." }),
    ]);
    expect(projection.elements[0]!.resolution).toBeNull();
  });

  it("leaves the card open when a marker has no valid answers for the set", () => {
    const malformed: AskUserAnswers[] = [{ missing: "Core" }, { widgets: ["Core"] }, { layouts: "Rail" }, { widgets: " " }];
    for (const answers of malformed) {
      const body = formatAnswersMessage(SET, answers);
      const projection = projectNexusInteractive([askRow(), row({ key: "invalid-marker", mine: true, body })]);
      expect(projection.elements[0]?.resolution).toBeNull();
      expect(projection.rowRoles.has("invalid-marker")).toBe(false);
    }
  });

  it("ignores markers for sets this transcript does not hold", () => {
    const projection = projectNexusInteractive([row({ key: "u", mine: true, body: formatDeclineMessage(SET) })]);
    expect(projection.rowRoles.size).toBe(0);
  });

  it("feeds the chat contract: the element row and a pointer instead of the raw answers text", () => {
    const rows = [
      askRow(),
      row({ key: "user-answers", mine: true, when: 2000, body: formatAnswersMessage(SET, { widgets: "Core" }) }),
    ];
    const contract = buildNexusChatContract({
      chatPlane: createChatPlaneContract(),
      mode: "session",
      target: "coordinator",
      operatorName: "me",
      inFlight: false,
      onSubmit: async () => {},
      rows,
      interactive: projectNexusInteractive(rows),
    });
    const [elementRow, referenceRow] = contract.core.transcript.rows;
    expect(elementRow).toMatchObject({
      kind: "message",
      renderKind: NEXUS_INTERACTIVE_ELEMENT_KIND,
      metadata: { [INTERACTIVE_ELEMENT_ID_KEY]: "ask_0123456789ab" },
      content: "Widgets: Which widgets?\nLayouts: Which layouts?",
    });
    expect(referenceRow).toMatchObject({
      kind: "message",
      role: "user",
      renderKind: NEXUS_INTERACTIVE_REFERENCE_KIND,
      metadata: { [INTERACTIVE_ELEMENT_ID_KEY]: "ask_0123456789ab", [INTERACTIVE_REFERENCE_LABEL_KEY]: "Answers sent" },
    });
  });

  describe("ask-user Lens commands sent as ordinary messages", () => {
    const ENVELOPE = JSON.stringify({ type: "ask-user", source: "coordinator", payload: { id: "ask_0123456789ab", ...ARGS } });
    const envelopeRow = (key = "m1", partial: Partial<NexusConversationRow> = {}) =>
      row({ key, body: ENVELOPE, messageId: key, ...partial });

    it("draws the same card as the tool call, in an agent session, a direct conversation and a channel", () => {
      for (const mode of ["session", "dm", "thread"] as const) {
        const projection = projectNexusInteractive([envelopeRow()], { mode });
        expect(projection.elements.map((element) => element.set)).toEqual([SET]);
        expect(projection.elements[0]?.askedBy).toBe("coordinator");
        expect(projection.rowRoles.get("m1")).toMatchObject({ kind: "element", elementId: "ask_0123456789ab" });
      }
    });

    it("never makes a card of the operator's own message, or of anything that does not validate", () => {
      const invalid = JSON.stringify({
        type: "ask-user", source: "coordinator",
        payload: { id: "ask_x", questions: [{ header: "H", question: "Q?", options: [{ label: "Only one" }] }] },
      });
      const bare = JSON.stringify({ set_id: "ask_bare", ...ARGS });
      for (const mode of ["session", "dm", "thread"] as const) {
        const projection = projectNexusInteractive([
          envelopeRow("mine", { mine: true, author: "Principal" }),
          row({ key: "invalid", body: invalid }),
          row({ key: "prose", body: `Here is my ask: ${ENVELOPE}` }),
          row({ key: "unknown", body: JSON.stringify({ type: "ask-users", source: "x", payload: { id: "a", ...ARGS } }) }),
          ...(mode === "session" ? [] : [row({ key: "bare", body: bare })]),
        ], { mode });
        expect(projection.elements).toEqual([]);
        expect(projection.rowRoles.size).toBe(0);
      }
    });

    it("takes the operator's answers and decline back from ordinary marker messages, and replays the same", () => {
      const answers: AskUserAnswers = { widgets: "Core", layouts: ["Bento", "Rail"] };
      const rows = [
        envelopeRow(),
        row({ key: "a1", mine: true, author: "Principal", sessionId: null, when: 2000, body: formatAnswersMessage(SET, answers) }),
      ];
      const first = projectNexusInteractive(rows, { mode: "thread" });
      expect(first.elements[0]?.resolution).toEqual({ status: "accept", answers, at: 2000 });
      expect(first.rowRoles.get("a1")).toEqual({ kind: "reference", elementId: "ask_0123456789ab", label: "Answers sent" });
      // A reconnect replays the same rows: the same card and answers.
      expect(projectNexusInteractive(rows.map((each) => ({ ...each })), { mode: "thread" })).toEqual(first);

      const declined = projectNexusInteractive(
        [envelopeRow(), row({ key: "d1", mine: true, author: "Principal", sessionId: null, body: formatDeclineMessage(SET) })],
        { mode: "dm" },
      );
      expect(declined.elements[0]?.resolution?.status).toBe("decline");
    });

    it("in a channel, keeps a question's discussion to the operator and the agent that asked", () => {
      const question = SET.questions[0]!;
      const rows = [
        envelopeRow("m1", { sessionId: null }),
        row({ key: "u1", mine: true, author: "Principal", sessionId: null, body: formatQuestionThreadMessage(SET, question, "Why all?") }),
        row({ key: "x1", author: "helper", sessionId: null, body: formatQuestionThreadMessage(SET, question, "Not mine to answer") }),
        row({ key: "t1", author: "coordinator", sessionId: null, body: formatQuestionThreadMessage(SET, question, "Because the core four hide the board") }),
      ];
      const projection = projectNexusInteractive(rows, { mode: "thread" });
      expect(projection.elements[0]?.threads.widgets?.map((entry) => entry.rowKey)).toEqual(["u1", "t1"]);
      expect(projection.rowRoles.has("x1")).toBe(false);
    });

    it("feeds a channel's chat contract the card row, as it does a session's", () => {
      const rows = [envelopeRow()];
      const chat = buildNexusChatContract({
        chatPlane: createChatPlaneContract(), mode: "thread", target: "general", operatorName: "Principal",
        inFlight: false, onSubmit: async () => {}, rows, interactive: projectNexusInteractive(rows, { mode: "thread" }),
      });
      const projected = chat.core.transcript.rows.find((candidate) => candidate.id === "m1");
      expect(projected).toMatchObject({ renderKind: NEXUS_INTERACTIVE_ELEMENT_KIND });
    });
  });

  it("changes nothing for a lane without interactive rows", () => {
    const rows = [row({ key: "a", body: "hello" }), askRow("t", "bash")];
    const base = { chatPlane: createChatPlaneContract(), mode: "session" as const, target: "coordinator", operatorName: "me", inFlight: false, onSubmit: async () => {}, rows };
    const plain = buildNexusChatContract(base);
    const projected = buildNexusChatContract({ ...base, interactive: projectNexusInteractive(rows) });
    expect(projected.core.transcript.rows).toEqual(plain.core.transcript.rows);
  });
});
