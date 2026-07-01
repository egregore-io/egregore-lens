import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHAT_WATERMARK_PLACEMENT,
  placementToCssVars,
} from "./chatWatermarkPlacement";

describe("chat watermark placement", () => {
  it("turns placement into CSS variables for the chat surface", () => {
    expect(
      placementToCssVars(DEFAULT_CHAT_WATERMARK_PLACEMENT),
    ).toEqual({
      "--lens-chat-watermark-opacity": "0.63",
      "--lens-chat-watermark-size": "1775px",
      "--lens-chat-watermark-x": "552px",
      "--lens-chat-watermark-y": "140px",
    });
  });
});
