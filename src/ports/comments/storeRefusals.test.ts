import { expect, it } from "vitest";
import { LensStoreError } from "@/threads/storage/transport";
import { toPortError } from "./runtimeCommentsPort";

it.each([
  ["stale_revision", "failed"], ["conflict", "failed"], ["wrong_boot", "unavailable"], ["rate_limited", "unavailable"],
  ["ref_counter_conflict", "failed"], ["forbidden", "unavailable"], ["comment_link_changed", "link_changed"], ["comment_membership_changed", "membership_changed"],
])("explains %s without the store's own words", (kind, code) => {
  const error = toPortError(new LensStoreError(kind, "stale revision for subject '[\"board\"]': expected 3, actual 4"));
  expect(error.code).toBe(code);
  expect(error.message).not.toMatch(/subject|revision|actual/);
});

it("keeps the words of a refusal that already speaks to the person", () => {
  expect(toPortError(new LensStoreError("not_found", "Ticket not found"))).toMatchObject({ code: "not_found", message: "Ticket not found" });
});
