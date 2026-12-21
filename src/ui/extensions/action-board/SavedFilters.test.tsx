// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { FilterChips, useSavedFilters, restoreFilters } from "./SavedFilters";
import { EMPTY_LIST_FILTER, listFilterActive } from "./actionBoardListModel";
import { publishTicketOwnerNames } from "@/lib/ticketOwnerNamesCache";

afterEach(cleanup);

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
it("resolves owner and reviewer ids across loaded projects and humanizes priority, type, and UI part chips", () => {
  publishTicketOwnerNames("proj-alpha", [{ id: "a_verifier", label: "Verifier" }, { id: "a_tester", label: "Tester" }]);
  render(
    <FilterChips
      filter={{
        ...EMPTY_LIST_FILTER,
        priorities: new Set(["urgent"]),
        types: new Set(["bug"]),
        assignees: new Set(["a_verifier"]),
        facets: { Reviewer: new Set(["a_tester"]), "UI part": new Set(["ui"]) },
      }}
      change={() => {}}
    />,
  );
  expect(screen.getByRole("button", { name: "Remove Priority: Urgent" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove Type: Bug" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove Owner: Verifier" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove Reviewer: Tester" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Remove UI part: UI" })).toBeTruthy();
});
