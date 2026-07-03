import { describe, expect, it } from "vitest";
import { chatRowsToState, type ChatUiRow } from "./chatRowCache";

describe("chatRowsToState", () => {
  it("preserves message metadata from broker-hydrated PACT rows", () => {
    const rows: ChatUiRow[] = [
      {
        key: "s1:chat:message:m1",
        row_id: "chat:message:m1",
        session_id: "s1",
        surface: "chat",
        seq: 1,
        kind: "message",
        created_at_ms: 1,
        updated_at_ms: 1,
        payload: {
          message: {
            id: "m1",
            role: "user",
            content: "Describe the attached image.",
            timestamp: 1,
            metadata: {
              media_refs: [
                {
                  media_kind: "image",
                  mime_type: "image/png",
                  path: "/tmp/session/media/blobs/extensionless-sha",
                },
              ],
            },
          },
        },
      },
    ];

    expect(chatRowsToState(rows).messages[0]?.metadata).toEqual({
      media_refs: [
        {
          media_kind: "image",
          mime_type: "image/png",
          path: "/tmp/session/media/blobs/extensionless-sha",
        },
      ],
    });
  });
});
