// @vitest-environment jsdom
// No-timer fix (Lens half) and T-479: requests may arrive untimed (deadlineMs/deadlineAtMs absent
// or null); Lens keeps them answerable with no countdown. Question cards offer a write-in.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createChatPlaneContract } from "@/plugin/chat-plane";
import { ChatContractProvider } from "@/ui/features/chat/chatContractContext";
import { AuxiliaryChatBar } from "@/ui/features/chat/composer/AuxiliaryChatBar";
import { usePermissionControls } from "./permissionControls";
import { readHookRequest, type LaneHookRequest } from "./hookRequestTypes";

afterEach(cleanup);

const lane = { gatewayUrl: "http://example.invalid", sessionId: "s", agentId: "a" };
const witness = { streamIncarnation: "inc", offerSeq: 1 };

function wire(extra: Record<string, unknown>) {
  return {
    requestId: "req-1",
    method: "session/request_permission",
    harness: "claude",
    agentId: "a",
    sessionId: "s",
    runtimeId: "s",
    createdAtMs: 1,
    params: {
      sessionId: "s",
      toolCall: { toolCallId: "t1", title: "Bash: ls", kind: "execute", status: "pending" },
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    },
    ...extra,
  };
}

describe("untimed requests", () => {
  it("reads a request with no deadline fields, or null ones, as untimed", () => {
    for (const extra of [{}, { deadlineMs: null, deadlineAtMs: null }]) {
      const row = readHookRequest(wire(extra), lane, "s", witness);
      expect(row, JSON.stringify(extra)).not.toBeNull();
      expect(row?.deadlineAtMs).toBeUndefined();
      expect(row?.deadlineMs).toBeUndefined();
    }
  });

  it("still reads a timed request, and refuses a malformed deadline", () => {
    const timed = readHookRequest(wire({ deadlineMs: 5000, deadlineAtMs: 6000 }), lane, "s", witness);
    expect(timed?.deadlineAtMs).toBe(6000);
    expect(readHookRequest(wire({ deadlineMs: "soon", deadlineAtMs: 6000 }), lane, "s", witness)).toBeNull();
    expect(readHookRequest(wire({ deadlineMs: 5000, deadlineAtMs: -1 }), lane, "s", witness)).toBeNull();
  });
});

function mount(row: LaneHookRequest) {
  const rows = [row];
  const reply = vi.fn().mockResolvedValue(undefined);
  const store = { forLane: () => rows, watchLane: () => () => {}, subscribe: () => () => {}, reply, alwaysAllow: vi.fn() };
  function Bar() {
    const controls = usePermissionControls(store, lane, "Agent", true);
    const contract = createChatPlaneContract().buildConversation({
      identity: { chatId: "test", scope: "primary", sessionId: "s" },
      transcript: { messages: [], rows: [] },
      composer: { submit: vi.fn() },
      addOns: { controlRequests: { requests: controls?.requests ?? [] } },
    });
    return (
      <ChatContractProvider contract={contract}>
        <AuxiliaryChatBar />
      </ChatContractProvider>
    );
  }
  const view = render(<Bar />);
  return { reply, view };
}

describe("untimed cards", () => {
  it("shows an untimed approval with no countdown and keeps it answerable", async () => {
    const row = readHookRequest(wire({}), lane, "s", witness)!;
    const { reply, view } = mount(row);
    expect(view.container.querySelector(".lens-composer-auxbar-countdown")).toBeNull();
    expect(screen.queryByLabelText(/Time remaining/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
  });
});

describe("AskUserQuestion write-in answers", () => {
  // The exact form the daemon sends for a Claude AskUserQuestion with options.
  const claudeQuestion = (otherDescription: string) =>
    readHookRequest(
      {
        requestId: "req-q",
        method: "elicitation/create",
        harness: "claude",
        agentId: "a",
        sessionId: "s",
        runtimeId: "s",
        createdAtMs: 1,
        params: {
          sessionId: "s",
          mode: "form",
          message: "Deploy target",
          requestedSchema: {
            type: "object",
            properties: {
              question_0: {
                type: "string",
                title: "Region",
                description: "Which region?",
                oneOf: [
                  { const: "us-east-1", title: "us-east-1" },
                  { const: "eu-west-1", title: "eu-west-1" },
                ],
              },
              question_0_other: { type: "string", title: "Region (Other)", description: otherDescription },
            },
          },
        },
      },
      lane,
      "s",
      witness,
    )!;

  it("offers a visible write-in and sends only the typed answer", async () => {
    const { reply } = mount(claudeQuestion("Type your own answer..."));
    const box = screen.getByLabelText("Region (Other)") as HTMLInputElement;
    expect(box.placeholder).toBe("Type your own answer...");
    fireEvent.change(box, { target: { value: "ap-south-1" } });
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
    expect(reply.mock.calls[0][1]).toEqual({ action: "accept", content: { question_0_other: "ap-south-1" } });
  });

  it("uses the concise write-in prompt even when the daemon sends a long description", () => {
    mount(claudeQuestion("Custom answer for: Which region?"));
    const box = screen.getByLabelText("Region (Other)") as HTMLInputElement;
    expect(box.placeholder).toBe("Type your own answer...");
  });

  it("uses the same write-in prompt for an Other companion without choices", () => {
    const row = claudeQuestion("Provider description");
    const props = (row as any).requestedSchema.properties;
    delete props.question_0.oneOf;
    props.question_0._meta = {isSecret: true};
    mount(row);
    const box = screen.getByLabelText("Region (Other)") as HTMLInputElement;
    expect(box.type).toBe("password");
    expect(box.placeholder).toBe("Type your own answer...");
  });

  it("does not submit a provider default as a typed Other answer", async () => {
    const row = claudeQuestion("Provider description");
    const props = (row as any).requestedSchema.properties;
    props.question_0.default = "us-east-1";
    props.question_0_other.default = "not-entered";
    const {reply} = mount(row);
    fireEvent.click(screen.getByRole("button", {name: "Accept"}));
    await waitFor(() => expect(reply).toHaveBeenCalledTimes(1));
    expect(reply.mock.calls[0][1]).toEqual({action:"accept",content:{question_0:"us-east-1"}});
  });
});

it("does not silently strip a supplied absolute deadline", () => {
  const row = readHookRequest(wire({deadlineAtMs:6000}), lane, "s", witness);
  expect(row === null || row.deadlineAtMs === 6000).toBe(true);
});
