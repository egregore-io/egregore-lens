// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { NexusMember } from "./model";
import { orderByNews, rankOf, useSteadyOrder } from "./railOrder";

const member = (name: string) => ({ name, sessionId: `s_${name}`, agentId: `a_${name}` }) as unknown as NexusMember;
const people = ["dora", "ada", "cleo", "bruno"].map(member);

it("puts first who waits, then who has something unread, then who works, each by name", () => {
  const news: Record<string, Parameters<typeof rankOf>[0]> = {
    ada: { waiting: false, unseen: false, working: false }, bruno: { waiting: false, unseen: false, working: true },
    cleo: { waiting: false, unseen: true, working: false }, dora: { waiting: true, unseen: false, working: false },
  };
  expect(orderByNews(people, (row) => rankOf(news[row.name])).map((row) => row.name)).toEqual(["dora", "cleo", "bruno", "ada"]);
});

it("leaves a line where it was pressed, also when its messages are read by that", () => {
  const { result, rerender } = renderHook(({ unread, open }: { unread: string[]; open: string | null }) =>
    useSteadyOrder(people, "s_bruno", (row) => unread.includes(row.name), () => false, (row) => row.name === open), { initialProps: { unread: ["dora"], open: null as string | null } });
  const names = () => result.current.map((row) => row.name);
  expect(names()).toEqual(["dora", "bruno", "ada", "cleo"]);
  rerender({ unread: [], open: "dora" });
  expect(names()).toEqual(["dora", "bruno", "ada", "cleo"]);
  rerender({ unread: [], open: "ada" });
  expect(names()).toEqual(["bruno", "ada", "cleo", "dora"]);
});
