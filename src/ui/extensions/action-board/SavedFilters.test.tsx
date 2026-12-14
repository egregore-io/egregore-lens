// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import { useSavedFilters, restoreFilters } from "./SavedFilters";
import { EMPTY_LIST_FILTER, listFilterActive } from "./actionBoardListModel";

it("saves a filter per project and view and forgets a removed filter", () => {
  const open = () => renderHook(({scope,view}) => useSavedFilters(scope,view),
    {initialProps:{scope:"lens",view:"list"}});
  const first = open();
  act(()=>first.result.current[1]({...EMPTY_LIST_FILTER,types:new Set(["bug"])}));
  first.rerender({scope:"lens",view:"kanban"});
  expect(listFilterActive(first.result.current[0])).toBe(false);
  first.rerender({scope:"nexus",view:"list"});
  expect(listFilterActive(first.result.current[0])).toBe(false);
  first.unmount();
  const next = open();
  expect([...next.result.current[0].types]).toEqual(["bug"]);
  act(()=>next.result.current[1](EMPTY_LIST_FILTER));
  next.unmount();
  const last = open();
  expect(listFilterActive(last.result.current[0])).toBe(false);
  last.unmount();
});
it("discards malformed persisted filters", () => {
  expect([...restoreFilters({types:["Story","epic","bug"]}).types]).toEqual(["bug"]);
  expect(listFilterActive(restoreFilters({tags:3,summary:"unknown",priorities:[null,"maybe"]}))).toBe(false);
});
