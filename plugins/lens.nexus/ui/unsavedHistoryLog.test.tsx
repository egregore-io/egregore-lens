// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { NexusConversationRow } from "./chatContract";
import { emitChatStreamLog } from "./chatStreamLog";
import { NO_UNSAVED_ROWS, UNSAVED_ANSWER_GRACE_MS, useUnsavedHistoryLog } from "./unsavedHistoryLog";

vi.mock("./chatStreamLog", () => ({ emitChatStreamLog: vi.fn() }));

const answer = (extra: Partial<NexusConversationRow>) =>
  ({ key: "k", mine: false, bridgeTurnId: "turn_1", bridgeUnsaved: true, ...extra }) as NexusConversationRow;
const base = { agent: "Harbor", sessionId: "s_1", messages: "", rows: NO_UNSAVED_ROWS };

describe("useUnsavedHistoryLog", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.mocked(emitChatStreamLog).mockClear(); });
  afterEach(() => { vi.useRealTimers(); });

  it("logs a late message once while it stays late", () => {
    const view = renderHook((props: typeof base) => useUnsavedHistoryLog(props), { initialProps: { ...base, messages: "m1 m2" } });
    view.rerender({ ...base, messages: "m1 m2" });
    expect(emitChatStreamLog).toHaveBeenCalledTimes(1);
    expect(emitChatStreamLog).toHaveBeenCalledWith(expect.objectContaining({
      event: "chat.history.message_not_saved_yet", level: "error", sessionId: "s_1", data: { clientMessageIds: ["m1", "m2"] },
    }));
  });

  it("logs a finished answer only when it stays unsaved", () => {
    const ended = [answer({ liveTurnEnded: true })];
    const view = renderHook((props: typeof base) => useUnsavedHistoryLog(props), { initialProps: { ...base, rows: ended as readonly NexusConversationRow[] } });
    vi.advanceTimersByTime(UNSAVED_ANSWER_GRACE_MS - 1);
    view.rerender({ ...base, rows: [answer({ liveTurnEnded: true, bridgeUnsaved: false })] });
    vi.advanceTimersByTime(UNSAVED_ANSWER_GRACE_MS);
    expect(emitChatStreamLog).not.toHaveBeenCalled();

    view.rerender({ ...base, rows: [answer({}), answer({ liveTurnEnded: true, bridgeTurnId: "turn_2" })] });
    vi.advanceTimersByTime(UNSAVED_ANSWER_GRACE_MS);
    expect(emitChatStreamLog).toHaveBeenCalledTimes(1);
    expect(emitChatStreamLog).toHaveBeenCalledWith(expect.objectContaining({
      event: "chat.history.answer_not_saved_yet", data: { turnIds: ["turn_2"] },
    }));
  });
});
