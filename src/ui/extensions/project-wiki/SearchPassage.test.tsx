// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createHash, webcrypto } from "node:crypto";
import { readPassage, SearchPassage } from "./SearchPassage";
import type { NerveSearchResult } from "./useNerveSearch";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/ui/extensions/host", async original => ({
  ...await original<typeof import("@/ui/extensions/host")>(), readProjectDoc: read,
}));
const lines = ["# Zoë", "", "## Decisions", "", "| Ticket | Ruling |", "|---|---|", "| T-132 | Ready |",
  "| T-1320 | Later |", "", "## Private draft", "", "Outside the section."];
const content = lines.join("\r\n");
const span = (start: number, end: number) => ({
  start_line: start, end_line: end,
  start_byte: Buffer.byteLength(lines.slice(0, start - 1).join("\r\n") + "\r\n"),
  end_byte: Buffer.byteLength(lines.slice(0, end).join("\r\n")),
});
const hit: NerveSearchResult = {
  path: "/p/docs/test.md", slug: "test", kind: "docs", title: "Test", snippet: "Ready",
  sha256: createHash("sha256").update(content).digest("hex"),
  passage: {document_id:"a", revision_id:"v", block_id:"row", source_id:"project-home", access_scope_id:"local-operator",
    audience:"internal", block_kind:"table_row", heading_path:["Zoë","Decisions"], range:span(7,7),parent_range:span(3,8)},
};
const doc = { ...hit, content, project_id:"p" };
beforeEach(() => { vi.stubGlobal("crypto", webcrypto); read.mockResolvedValue(doc); });
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.unstubAllGlobals(); });

it("reads a single row with column names, then expands inside the same section", async () => {
  const open = vi.fn(), close = vi.fn();
  render(<SearchPassage selection={{projectId:"p", hit, open, from:document.createElement("button")}} close={close}/>);
  await screen.findByRole("columnheader",{name:"Ruling"});
  expect(screen.getByRole("cell",{name:"Ready"})).toBeTruthy();
  expect(screen.queryByText("Later")).toBeNull();
  fireEvent.click(screen.getByText("Show section"));
  await screen.findByText("Later");
  expect(screen.queryByText(/Outside the section/)).toBeNull();
  fireEvent.click(screen.getByText("Open current page"));
  expect(open).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
});

it.each([{project_id:"other"},{slug:"other"},{content:content.replace("Ready","Removed")},{sha256:"f".repeat(64)}])(
  "withholds a stale or misrouted result %#", async patch => {
    read.mockResolvedValueOnce({...doc,...patch});
    expect(await readPassage("p",hit)).toBeNull();
  },
);

it("rejects an out-of-section span", async () => {
  expect(await readPassage("p",{...hit, passage:{...hit.passage!, parent_range:span(3,5)}})).toBeNull();
});
