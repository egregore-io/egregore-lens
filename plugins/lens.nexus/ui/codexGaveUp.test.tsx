// @vitest-environment jsdom
// T-465 follow-up: Codex closes an unanswered question itself (~2 min). Nexus settles it as
// expired/timeout; Lens keeps the card as "Codex gave up waiting", and a late answer is sent to
// the agent as an ordinary message. Secret questions are answered in the terminal only.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "@/ui/features/chat/chatContractContext";
import { AuxiliaryChatBar } from "@/ui/features/chat/composer/AuxiliaryChatBar";
import { lateAnswerText, usePermissionControls } from "./permissionControls";
import { readSettlement, retired, type HookSettlement, type LaneHookRequest } from "./hookRequestTypes";

afterEach(cleanup);
it("review: a native follow-up does not assert the operator never answered", async () => {
  const send=vi.fn().mockResolvedValue(undefined);
  const {reply}=mount(gaveUpRow({state:"dismissed",resolvedBy:"native", nativeEvidence:{
    trackerContinuous:true,keyInputAfterAsk:true,emptyAnswers:false,elapsedMs:4000
  }}),send);
  fireEvent.click(screen.getByLabelText("production"));
  fireEvent.click(screen.getByRole("button",{name:"Send late answer"}));
  await waitFor(()=>expect(send).toHaveBeenCalledOnce());
  expect(reply).not.toHaveBeenCalled();
  expect(send.mock.calls[0][0]).not.toMatch(/before I answered|timed out/i);
});
it("review: neutral native dismissal uses a non-danger action", () => {
  mount(gaveUpRow({state:"dismissed", resolvedBy:"native"}));
  expect(screen.getByRole("button",{name:"Dismiss"}).classList.contains("lens-composer-auxbar-control-btn-danger")).toBe(false);
});
it("review: unknown resolution on a Claude form remains visible as a neutral notice", () => {
  const row=gaveUpRow({harness:"claude",state:"dismissed",resolvedBy:"future-resolver"});
  row.settledAtMs=Date.now();
  const {view}=mount(row);
  expect(view.container.textContent?.trim()).not.toBe("");
  expect(view.container.textContent).not.toMatch(/Answered in Lens|gave up|allowed by/i);
});

it.each(["native", "future-resolver"])("shows a neutral, non-actionable notice for a permission resolved by %s", (resolvedBy) => {
  const send = vi.fn();
  const row: LaneHookRequest = {
    ...lane, runtimeId: "s", harness: "codex", streamIncarnation: "inc", offerSeq: 1,
    requestId: "permission", method: "session/request_permission",
    toolCall: { toolCallId: "call", title: "Deploy target" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    state: "pending", submitting: false, createdAtMs: 1,
  };
  const { view } = mount(retired(row, {
    requestId: row.requestId, state: "dismissed", resolvedBy, settledAtMs: Date.now(),
  }), send);
  expect(screen.getByRole("status").textContent).toBe("Request resolved");
  expect(view.container.querySelector("[data-settled-state='neutral']")).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

const lane = { gatewayUrl: "http://example.invalid", sessionId: "s", agentId: "a" };

function gaveUpRow(opts: {
  harness?: string;
  secret?: boolean;
  state?: "expired" | "dismissed";
  resolvedBy?: HookSettlement["resolvedBy"];
  nativeEvidence?: unknown;
  schema?: Record<string, unknown>;
} = {}) {
  const row: LaneHookRequest = {
    ...lane, runtimeId: "s", harness: opts.harness ?? "codex", streamIncarnation: "inc", offerSeq: 1,
    requestId: "codex-q:s:7:1", method: "elicitation/create", mode: "form", message: "Deploy target",
    state: "pending", submitting: false,
    createdAtMs: 1, deadlineMs: 300000, deadlineAtMs: 300001,
    requestedSchema: opts.schema ?? { type: "object", properties: {
      question_0: { type: "string", title: "Target", oneOf: [{ const: "staging", title: "staging" }, { const: "production", title: "production" }],
        ...(opts.secret ? { _meta: { isSecret: true } } : {}) },
      question_0_other: { type: "string", title: "Target (Other)" },
    } },
  };
  const settlement = readSettlement({
    requestId: row.requestId,
    state: opts.state ?? "expired",
    resolvedBy: opts.resolvedBy ?? "timeout",
    settledAtMs: 5,
    nativeEvidence: opts.nativeEvidence,
  });
  if (!settlement) throw new Error("Invalid test settlement");
  return retired(row, settlement);
}

function mount(row: LaneHookRequest, sendLateAnswer?: (text: string) => Promise<void>) {
  const rows = [row];
  const reply = vi.fn().mockResolvedValue(undefined);
  const store = { forLane: () => rows, watchLane: () => () => {}, subscribe: () => () => {}, reply, alwaysAllow: vi.fn() };
  function Bar() {
    const controls = usePermissionControls(store, lane, "Agent", true, sendLateAnswer);
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "t", scope: "primary", sessionId: "s" },
      transcript: { messages: [], rows: [] },
      composer: { submit: vi.fn() },
      addOns: { controlRequests: { requests: controls?.requests ?? [], ...(controls?.settledNotice ? { settledNotice: controls.settledNotice } : {}) } },
    });
    return <ChatContractProvider contract={contract}><AuxiliaryChatBar /></ChatContractProvider>;
  }
  return { reply, view: render(<Bar />) };
}

it("keeps the card as 'Codex gave up waiting' and sends a late answer as a message", async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const { reply } = mount(gaveUpRow(), send);
  expect(screen.getByText("Codex gave up waiting")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("production"));
  fireEvent.click(screen.getByRole("button", { name: "Send late answer" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0][0]).toBe('Your question "Deploy target" timed out before I answered. My answer: Target: production');
  expect(reply).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByText("Codex gave up waiting")).toBeNull());
});

it.each(["native", "future-resolver"])("renders %s as a neutral Codex resolution", (resolvedBy) => {
  const { view } = mount(gaveUpRow({ state: "dismissed", resolvedBy }));
  expect(screen.getByText("Resolved in Codex").classList.contains("lens-composer-auxbar-label")).toBe(true);
  expect(view.container.querySelector("[data-settled-state], .lens-composer-auxbar-countdown")).toBeNull();
  expect(screen.queryByText(/gave up|answered|answer in the terminal/i)).toBeNull();
  expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send late answer" })).toBeNull();
});

it.each([
  [true, false, true, "Terminal tracked throughout", "No typing seen since it was asked", "Answers were empty"],
  [true, true, false, "Terminal tracked throughout", "Typing seen after it was asked", "Answers contained content"],
  [false, null, true, "Terminal tracking was interrupted or unavailable", "Typing could not be checked", "Answers were empty"],
  [true, false, null, "Terminal tracked throughout", "No typing seen since it was asked", "Answers were not reported"],
] as const)("keeps native evidence in details (%s, %s, %s)", (trackerContinuous, keyInputAfterAsk, emptyAnswers, terminal, typing, answers) => {
  const { view } = mount(gaveUpRow({
    state: "dismissed",
    resolvedBy: "native",
    nativeEvidence: { trackerContinuous, keyInputAfterAsk, emptyAnswers, elapsedMs: 1240 },
  }));
  const title = screen.getByText("Resolved in Codex");
  expect(title.textContent).toBe("Resolved in Codex");
  const expand = screen.getByRole("button", { name: "Expand details" });
  expect(expand.getAttribute("aria-expanded")).toBe("false");
  expect(view.container.querySelector(".lens-composer-auxbar-details")?.getAttribute("data-open")).toBe("false");
  fireEvent.click(expand);
  const details = view.container.querySelector(".lens-composer-auxbar-details[data-open='true']");
  expect(details?.textContent?.split("\n")).toEqual([terminal, typing, answers, "Resolved after 1.24 seconds"]);
});

it("ignores malformed native evidence and still shows the neutral resolution", () => {
  mount(gaveUpRow({
    state: "dismissed",
    resolvedBy: "native",
    nativeEvidence: { trackerContinuous: true, keyInputAfterAsk: "yes", emptyAnswers: true, elapsedMs: 1240 },
  }));
  expect(screen.getByText("Resolved in Codex")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Expand details" })).toBeNull();
});

it("sends a late answer after a native resolution through the ordinary composer", async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  const { reply } = mount(gaveUpRow({ state: "dismissed", resolvedBy: "native" }), send);
  fireEvent.click(screen.getByLabelText("production"));
  fireEvent.click(screen.getByRole("button", { name: "Send late answer" }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0][0]).toBe('Following up on your question "Deploy target". My answer: Target: production');
  expect(reply).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByText("Resolved in Codex")).toBeNull());
});

it("a secret question can only be answered in the terminal", async () => {
  const send = vi.fn();
  mount(gaveUpRow({ secret: true }), send);
  expect(screen.queryByRole("button", { name: "Send late answer" })).toBeNull();
  expect(screen.getByText("Codex gave up waiting · answer in the terminal")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(screen.queryByText(/Codex gave up waiting/)).toBeNull());
  expect(send).not.toHaveBeenCalled();
});

it("without a way to send, the card still says so and points to the terminal", () => {
  mount(gaveUpRow());
  expect(screen.getByText("Codex gave up waiting · answer in the terminal")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Send late answer" })).toBeNull();
});

it.each([
  {},
  { properties: { target: { $ref: "#/$defs/target" } } },
  { properties: { target: { type: "string", _meta: { isSecret: "unknown" } } } },
  { properties: { target: { type: "object" } } },
])("renders Dismiss only when the continuation schema is unknown (%j)", (schema) => {
  const send = vi.fn();
  mount(gaveUpRow({ schema }), send);
  expect(screen.queryByRole("button", { name: "Send late answer" })).toBeNull();
  expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
  expect(send).not.toHaveBeenCalled();
});

it("retains the late question and field labels and options while scrubbing the live schema", () => {
  const row = gaveUpRow({ schema: { type: "object", properties: {
    target: {
      type: "string",
      title: "Target",
      description: "provider-only field description",
      default: "provider-supplied default",
      oneOf: [{ const: "staging", title: "Stage", description: "provider-only option description" }],
    },
    target_other: { type: "string", title: "Alternate target", default: "provider-supplied write-in" },
  } } });
  expect(row).toMatchObject({
    message: "Deploy target",
    requestedSchema: undefined,
    lateAnswer: { fields: [{
      id: "target", label: "Target", secret: false,
      options: [{ value: "staging", label: "Stage" }],
      otherField: { id: "target_other", label: "Alternate target", secret: false },
    }] },
  });
  expect(JSON.stringify(row)).not.toMatch(/provider-only|provider-supplied|initialValues/);
});

it("other expiries and terminal answers stay ordinary settled notices", () => {
  for (const row of [gaveUpRow({ harness: "claude" }), gaveUpRow({ state: "dismissed", resolvedBy: "tui" })]) {
    mount(row, vi.fn());
    expect(screen.queryByText(/Codex gave up waiting/)).toBeNull();
    cleanup();
  }
});

it("review: a choice-less Codex write-in supersedes the base answer in the ordinary message", async () => {
  const send = vi.fn().mockResolvedValue(undefined);
  mount(gaveUpRow({schema: {type: "object", properties: {
    question_0: {type: "string", title: "Target"},
    question_0_other: {type: "string", title: "Target (Other)"},
  }}}), send);
  const [base, other] = screen.getAllByRole("textbox");
  fireEvent.change(base, {target: {value: "staging"}});
  fireEvent.change(other, {target: {value: "production"}});
  fireEvent.click(screen.getByRole("button", {name: "Send late answer"}));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0][0]).toBe('Your question "Deploy target" timed out before I answered. My answer: Target: production');
});
it("a typed Other answer wins over the choice in the late message", () => {
  const row = gaveUpRow() as unknown as Parameters<typeof lateAnswerText>[0];
  expect(lateAnswerText(row, { question_0: "staging", question_0_other: "canary" })).toBe(
    'Your question "Deploy target" timed out before I answered. My answer: Target: canary',
  );
});


it("reads omitted unknown evidence as not checked / not reported", () => {
  const { view } = mount(gaveUpRow({
    state: "dismissed",
    resolvedBy: "native",
    nativeEvidence: { trackerContinuous: false, elapsedMs: 1240 },
  }));
  fireEvent.click(screen.getByRole("button", { name: "Expand details" }));
  const details = view.container.querySelector(".lens-composer-auxbar-details[data-open='true']");
  expect(details?.textContent).toContain("Typing could not be checked");
  expect(details?.textContent).toContain("Answers were not reported");
});
