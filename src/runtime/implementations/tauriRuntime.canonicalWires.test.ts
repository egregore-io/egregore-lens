import { describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => {
  const invokeBackend = vi.fn(async (command: string, args: Record<string, unknown>) => ({
    args,
    command,
    message_id: "message-1",
    mode: "before",
    path: "/tmp/lens-themes",
  }));
  return {
    hasBackendBridge: vi.fn(() => true),
    invokeBackend,
    invokeBackendWithDevFallback: vi.fn(
      async (options: { command: string; args?: Record<string, unknown> }) =>
        invokeBackend(options.command, options.args ?? {}),
    ),
    withTimeout: vi.fn((promise: Promise<unknown>) => promise),
  };
});

import { invokeBackend } from "../transports/nativeBackend";
import {
  appendSessionEvent,
  continueSession,
  getAuxiliaryBranchTranscript,
  getLensUiProjection,
  getLensUiProjectionWindow,
  getMessages,
  getPactStream,
  getToolUiDebugDump,
  initAgent,
  injectMessage,
  listSessionEvents,
  listSessionTools,
  listSessionToolTimelineEvents,
  resolveRewindTargetForMessage,
  respondControl,
  rewindSession,
  sendMessage,
  stopSend,
} from "./tauriCommands";
import {
  archiveSession,
  clearCurrentSession,
  deleteSession,
  generateSessionTitle,
  getSessionDetails,
  listSessions,
  loadSession,
  newSession,
  openThemesFolder,
  renameSession,
  reserveBranchSession,
  saveSession,
} from "./tauriDomains";

describe("runtime canonical wire names", () => {
  it("uses canonical wires for context rewind and theme folder commands", async () => {
    await resolveRewindTargetForMessage("message-1", "before", "session-1");
    await openThemesFolder();

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "context.resolve_rewind",
      "themes.open_folder",
    ]);
  });

  it("uses canonical sessions wire names", async () => {
    vi.mocked(invokeBackend).mockClear();

    await initAgent("opencode-go:deepseek-v4-pro", [], "session-1");
    await sendMessage("hello", "stream", "session-1");
    await continueSession("session-1");
    await stopSend("session-1");
    await respondControl("request-1", "approve", { session_id: "session-1" });
    await injectMessage("queued", "later", "session-1");
    await getAuxiliaryBranchTranscript("session-1");
    await rewindSession(0, { session_id: "session-1" });
    await getMessages("session-1");
    await listSessionTools("session-1");
    await appendSessionEvent({
      event_id: "event-1",
      kind: "test.event",
      payload: {},
      session_id: "session-1",
      timestamp_ms: 123,
    });
    await listSessionEvents("session-1");
    await listSessionToolTimelineEvents("session-1");
    await getToolUiDebugDump("session-1");
    await getLensUiProjection("session-1");
    await getLensUiProjectionWindow("session-1");
    await getPactStream("session-1");
    await listSessions({ fallback: false });
    await getSessionDetails("session-1");
    await saveSession("Title", "session-1");
    await loadSession("session-1");
    await clearCurrentSession();
    await newSession("opencode-go:deepseek-v4-pro");
    await reserveBranchSession({ branch_session_id: "branch-1" });
    await renameSession("session-1", "Title");
    await generateSessionTitle("session-1");
    await archiveSession("session-1");
    await deleteSession("session-1");

    expect(vi.mocked(invokeBackend).mock.calls.map((call) => call[0])).toEqual([
      "sessions.init_agent",
      "sessions.send_message",
      "sessions.continue_session",
      "sessions.stop_send",
      "sessions.respond_control",
      "sessions.inject_message",
      "sessions.get_auxiliary_branch_transcript",
      "sessions.rewind_session",
      "sessions.get_messages",
      "sessions.list_session_tools",
      "sessions.append_session_event",
      "sessions.list_session_events",
      "sessions.list_session_tool_timeline_events",
      "sessions.get_tool_ui_debug_dump",
      "sessions.get_lens_ui_projection",
      "sessions.get_lens_ui_projection_window",
      "sessions.get_pact_stream",
      "sessions.list_sessions",
      "sessions.get_session_details",
      "sessions.save_session",
      "sessions.load_session",
      "sessions.clear_current_session",
      "sessions.new_session",
      "sessions.reserve_branch_session",
      "sessions.rename_session",
      "sessions.generate_session_title",
      "sessions.archive_session",
      "sessions.delete_session",
    ]);
  });
});
