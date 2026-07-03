import { describe, expect, it, vi } from "vitest";

vi.mock("../transports/nativeBackend", () => ({
  invokeBackend: vi.fn(async (command: string, args: Record<string, unknown>) => ({
    args,
    command,
    task_id: "task-1",
  })),
}));

import { invokeBackend } from "../transports/nativeBackend";
import { sendMessage } from "./tauriCommands";

describe("sendMessage attachments", () => {
  it("passes image attachments to the canonical backend send_message command", async () => {
    await sendMessage(
      "Describe this image",
      "stream",
      "session-1",
      3,
      "client-1",
      [
        {
          path: "/tmp/cat.png",
          media_kind: "image",
          mime_type: "image/png",
          label: "cat.png",
        },
      ],
    );

    expect(invokeBackend).toHaveBeenCalledWith("sessions.send_message", {
      content: "Describe this image",
      mode: "stream",
      session_id: "session-1",
      navigation_epoch: 3,
      navigation_client_id: "client-1",
      attachments: [
        {
          path: "/tmp/cat.png",
          media_kind: "image",
          mime_type: "image/png",
          label: "cat.png",
        },
      ],
    });
  });
});
