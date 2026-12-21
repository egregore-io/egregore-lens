// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { PageSourcePreview } from "../PageSourcePreview";
import { parsePage } from "../pageFormat/parse";
import { HANDOFF_EXAMPLE } from "./local";

afterEach(cleanup);
const header = "---\nstage: Verify\nstages: [Write, Verify, Publish]\n---\n";

it("previews a pinned composition with two independently filled instances", () => {
  const result = parsePage(header + HANDOFF_EXAMPLE +
    '\n\n<Local name="Handoff" version="1" agent="triage" task="approval" />');
  expect(result.errors).toEqual([]);
  render(<PageSourcePreview page={result.page} />);
  expect(screen.getByText("Reviewer owns the reader.")).toBeTruthy();
  expect(screen.getByText("triage owns approval.")).toBeTruthy();
  expect(screen.getAllByText(/Stage 2 of 3/)).toHaveLength(2);
});

it.each([
  ['source="page"', 'source="network"'],
  ['<StageTrack />','<Ticket id="T-1" />'],
  ['agent="Reviewer"', 'agent="Reviewer" extra="a"'],
  ['agent="Reviewer"', 'agent="<script>"'],
  ['version="1"', 'version="2"'],
  ['{{agent}}', '{{other}}'],
  ['task="the reader"', 'task={alert(1)}'],
])("rejects invalid local declaration or input %s", (from, to) => {
  const result = parsePage(header+HANDOFF_EXAMPLE.replace(from,to)+"\n\nAfter");
  expect(result.errors.length).toBeGreaterThan(0);
  render(<PageSourcePreview page={result.page}/>);
  expect(screen.getByText("After")).toBeTruthy();
  expect(screen.queryByText("Reviewer owns the reader.")).toBeNull();
});

it("isolates definitions across pages and ignores fenced examples", () => {
  expect(parsePage(HANDOFF_EXAMPLE).errors).toEqual([]);
  const result = parsePage("~~~md\n"+HANDOFF_EXAMPLE+"\n~~~\n\n"+HANDOFF_EXAMPLE.split("\n").at(-1));
  expect(result.errors).toHaveLength(1);
});
