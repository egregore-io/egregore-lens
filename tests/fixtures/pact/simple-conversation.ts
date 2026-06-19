import type { LensProjectionWindow } from "@/lib/types";

export const SIM_SESSION_ID = "chat-sim-session";
const NOW = 1_781_250_000_000;

export const SIMPLE_PACT_CONVERSATION: LensProjectionWindow = {
  schema: "pact.stream.v1",
  session_id: SIM_SESSION_ID,
  branch_id: SIM_SESSION_ID,
  cycle: 1,
  revision: 1,
  surface: "chat",
  direction: "before",
  anchor: {},
  cursors: {},
  rows: [
    {
      row_id: "sim-row-1",
      session_id: SIM_SESSION_ID,
      seq: 1,
      kind: "message",
      payload: {
        message: {
          id: "sim-user-1",
          role: "user",
          content: "Hello from the simulator",
          timestamp: NOW,
        },
      },
      created_at_ms: NOW,
      updated_at_ms: NOW,
    },
    {
      row_id: "sim-row-2",
      session_id: SIM_SESSION_ID,
      seq: 2,
      kind: "message",
      payload: {
        message: {
          id: "sim-assistant-1",
          role: "assistant",
          content:
            "Hi — this is a replayed PACT turn.\n\n**Markdown check** with `inline code` and a [link](https://example.com).\n\n- first point\n- second point\n\n```ts\nconst lensValue = 42;\nconsole.log(lensValue);\n```",
          timestamp: NOW + 500,
        },
      },
      created_at_ms: NOW + 500,
      updated_at_ms: NOW + 500,
    },
  ],
  has_before: false,
  has_after: false,
};
