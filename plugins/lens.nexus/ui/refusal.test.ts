import { expect, it } from "vitest";
import { readRefusal, saysStopped } from "./refusal";

it.each(["cancelled", "turn cancelled", "ACP prompt turn was cancelled", "adapter error: strict ACP prompt was interrupted",
  "Internal error: Aborted", "Request interrupted by user"])("takes %s for a stop", text => {
  expect(saysStopped(text)).toBe(true);
});

it.each(["Connection interrupted", "request aborted by the provider", "Request aborted", "The operation was aborted due to timeout",
  "Your subscription was cancelled", "turn cancelled by the provider"])("does not take %s for a stop", text => {
  expect(saysStopped(text)).toBe(false);
});

it("takes a lost connection for one, but not the line to the program itself", () => {
  for (const how of ["interrupted", "aborted", "reset by peer", "closed", "was lost"]) {
    expect(readRefusal(`Connection ${how}`, false, {}).kind).toBe("no-connection");
  }
  expect(readRefusal("ACP connection closed", false, {}).kind).toBe("unknown");
});
