import { expect, it } from "vitest";
import { dayClock } from "./dayClock";

it("says when it was in words of the day", () => {
  const now = new Date(2026, 5, 10, 12, 0).getTime();
  expect(dayClock(new Date(2026, 5, 10, 0, 51).getTime(), now)).toBe("00:51");
  expect(dayClock(new Date(2026, 5, 9, 23, 20).getTime(), now)).toBe("Yesterday, 23:20");
  expect(dayClock(new Date(2026, 5, 3, 14, 20).getTime(), now)).toMatch(/3.*14:20$/);
});
